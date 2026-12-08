-- =============================================================
-- 018_peer_support.sql
--
-- Private support: one-off, anonymous, text-only chats between two
-- users. One person asks ("I need someone to talk to"), another
-- answers, a room for two opens. When it ends, it's gone.
--
-- Pieces:
--   1. support_requests  — the open "someone is waiting" queue.
--   2. support_chats     — the room. NEVER readable by clients: it
--                          holds both user ids, and a user id resolves
--                          to a public profile. Clients only ever see
--                          the JSON that the RPCs below hand back.
--   3. support_messages  — carries a sender ROLE, not a sender id, so
--                          the realtime payload can't deanonymize.
--   4. peer_blocks       — user-to-user "never match us again".
--   5. RPCs (SECURITY DEFINER) — the only write path.
--
-- Guests: the page signs visitors in with Supabase anonymous auth, so
-- they get a real auth.uid() (RLS works) without an account.
--   → Dashboard → Authentication → Sign In / Providers →
--     enable "Allow anonymous sign-ins" before shipping the page.
--
-- Idempotent / safe to re-run.
-- =============================================================

-- ────────────────────────────────────────────────────────────────
-- 0. Guests must not get a public profile row.
--    handle_new_user() (011) derives `user_xxxxxxxx` for any signup
--    without a username; an anonymous sign-in would land in profiles
--    and show up in counts. to_jsonb() instead of NEW.is_anonymous so
--    this can't break signups if the column is ever absent.
-- ────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_username     text;
  v_display_name text;
BEGIN
  IF coalesce((to_jsonb(NEW) ->> 'is_anonymous')::boolean, false) THEN
    RETURN NEW;
  END IF;

  v_username := NULLIF(NEW.raw_user_meta_data ->> 'username',     '');
  v_display_name := NULLIF(NEW.raw_user_meta_data ->> 'display_name', '');

  IF v_username IS NULL THEN
    v_username := 'user_' || substring(NEW.id::text from 1 for 8);
  END IF;

  INSERT INTO public.profiles (id, username, display_name, avatar_url)
  VALUES (NEW.id, v_username, v_display_name, NULL)
  ON CONFLICT (id) DO NOTHING;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.handle_new_user() FROM PUBLIC;


-- ────────────────────────────────────────────────────────────────
-- 1. Tables
-- ────────────────────────────────────────────────────────────────
-- Topic is a fixed key, never free text: the queue is visible to
-- everyone, so nothing a stranger typed may appear in it.
CREATE TABLE IF NOT EXISTS public.support_requests (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  topic        text NOT NULL DEFAULT 'just_talk'
               CHECK (topic IN ('just_talk','lonely','anxious','sad','tired','angry','numb','loss',
                'overwhelmed','scared','heartbreak','family','work_study',
                'self_doubt','cant_sleep','good_news')),
  lang         text NOT NULL DEFAULT 'en' CHECK (lang IN ('en','ru','uk')),
  status       text NOT NULL DEFAULT 'open'
               CHECK (status IN ('open','matched','cancelled','expired')),
  anon_ip      inet,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),   -- heartbeat from any open page
  -- Short on purpose: nobody should sit staring at a spinner. If no one
  -- is free in three minutes the ask closes and the page says so.
  expires_at   timestamptz NOT NULL DEFAULT now() + interval '3 minutes'
);

CREATE UNIQUE INDEX IF NOT EXISTS support_requests_one_open
  ON public.support_requests (user_id) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS support_requests_open_idx
  ON public.support_requests (created_at) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS support_requests_user_recent
  ON public.support_requests (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.support_chats (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id       uuid REFERENCES public.support_requests(id) ON DELETE SET NULL,
  seeker_id        uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  supporter_id     uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  -- Index into the client-side list of paper names ("quiet maple"…),
  -- so aliases translate with the UI. Fresh pair for every chat.
  seeker_alias     smallint NOT NULL,
  supporter_alias  smallint NOT NULL,
  topic            text NOT NULL,
  status           text NOT NULL DEFAULT 'active' CHECK (status IN ('active','ended')),
  seeker_ip        inet,
  supporter_ip     inet,
  created_at       timestamptz NOT NULL DEFAULT now(),
  last_activity_at timestamptz NOT NULL DEFAULT now(),
  ended_at         timestamptz,
  ended_by         uuid,
  reported_at      timestamptz,
  reported_by      uuid,
  report_reason    text,
  CHECK (seeker_id <> supporter_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS support_chats_one_active_seeker
  ON public.support_chats (seeker_id) WHERE status = 'active';
CREATE UNIQUE INDEX IF NOT EXISTS support_chats_one_active_supporter
  ON public.support_chats (supporter_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS support_chats_supporter_recent
  ON public.support_chats (supporter_id, created_at DESC);
CREATE INDEX IF NOT EXISTS support_chats_ended_idx
  ON public.support_chats (ended_at) WHERE status = 'ended';

CREATE TABLE IF NOT EXISTS public.support_messages (
  id          bigserial PRIMARY KEY,
  chat_id     uuid NOT NULL REFERENCES public.support_chats(id) ON DELETE CASCADE,
  -- 'system' rows are room events; content is then a code:
  --   'joined' | 'ended:seeker' | 'ended:supporter' | 'ended:idle'
  sender_role text NOT NULL CHECK (sender_role IN ('seeker','supporter','system')),
  content     text NOT NULL CHECK (char_length(content) BETWEEN 1 AND 1000),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS support_messages_chat_idx
  ON public.support_messages (chat_id, id);

CREATE TABLE IF NOT EXISTS public.peer_blocks (
  blocker_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  blocked_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (blocker_id, blocked_id)
);
CREATE INDEX IF NOT EXISTS peer_blocks_blocked_idx ON public.peer_blocks (blocked_id);


-- ────────────────────────────────────────────────────────────────
-- 2. Internal helpers
-- ────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public._peer_is_participant(p_chat uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.support_chats c
     WHERE c.id = p_chat
       AND auth.uid() IN (c.seeker_id, c.supporter_id)
  );
$$;

-- Same x-forwarded-for parsing as _enforce_author_block() (008).
CREATE OR REPLACE FUNCTION public._peer_client_ip()
RETURNS inet
LANGUAGE plpgsql
STABLE
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_xff text;
BEGIN
  BEGIN
    v_xff := current_setting('request.headers', true)::jsonb ->> 'x-forwarded-for';
  EXCEPTION WHEN OTHERS THEN
    RETURN NULL;
  END;
  IF v_xff IS NULL OR length(v_xff) = 0 THEN RETURN NULL; END IF;
  BEGIN
    RETURN trim(split_part(v_xff, ',', 1))::inet;
  EXCEPTION WHEN OTHERS THEN
    RETURN NULL;
  END;
END;
$$;

-- The only shape of a chat a client ever sees: no user ids.
CREATE OR REPLACE FUNCTION public._peer_chat_json(p_chat uuid, p_uid uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
  SELECT jsonb_build_object(
    'id',         c.id,
    'role',       CASE WHEN c.seeker_id = p_uid THEN 'seeker' ELSE 'supporter' END,
    'my_alias',   CASE WHEN c.seeker_id = p_uid THEN c.seeker_alias ELSE c.supporter_alias END,
    'peer_alias', CASE WHEN c.seeker_id = p_uid THEN c.supporter_alias ELSE c.seeker_alias END,
    'topic',      c.topic,
    'status',     c.status,
    'created_at', c.created_at
  )
  FROM public.support_chats c
  WHERE c.id = p_chat AND p_uid IN (c.seeker_id, c.supporter_id);
$$;

REVOKE ALL ON FUNCTION public._peer_client_ip()            FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._peer_chat_json(uuid, uuid)  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._peer_is_participant(uuid)   FROM PUBLIC, anon;
-- Called from the support_messages RLS policy, so the querying role needs it.
GRANT EXECUTE ON FUNCTION public._peer_is_participant(uuid) TO authenticated;


-- ────────────────────────────────────────────────────────────────
-- 3. RLS + grants
-- ────────────────────────────────────────────────────────────────
ALTER TABLE public.support_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.support_chats    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.support_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.peer_blocks      ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.support_requests FROM anon, authenticated;
REVOKE ALL ON public.support_chats    FROM anon, authenticated;
REVOKE ALL ON public.support_messages FROM anon, authenticated;
REVOKE ALL ON public.peer_blocks      FROM anon, authenticated;

-- Own request only: the waiting tab listens for it flipping to 'matched'.
GRANT SELECT ON public.support_requests TO authenticated;
DROP POLICY IF EXISTS support_requests_select_own ON public.support_requests;
CREATE POLICY support_requests_select_own
  ON public.support_requests FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

GRANT SELECT ON public.support_messages TO authenticated;
DROP POLICY IF EXISTS support_messages_select_participant ON public.support_messages;
CREATE POLICY support_messages_select_participant
  ON public.support_messages FOR SELECT TO authenticated
  USING (public._peer_is_participant(chat_id));

-- support_chats / peer_blocks: no policies, no grants. Everything goes
-- through the RPCs. No INSERT/UPDATE/DELETE policy anywhere above, so a
-- client can't forge a message, a match or a block.

GRANT ALL ON public.support_requests, public.support_chats,
             public.support_messages, public.peer_blocks TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.support_messages_id_seq TO service_role;


-- ────────────────────────────────────────────────────────────────
-- 4. peer_state() — "where am I?" + heartbeat.
--    Polled every few seconds while an ask is open, from whatever
--    page of the site the person is on (JS/peer-watch.js), and every
--    ~20s inside a room. It keeps the ask alive (one whose browser is
--    gone drops out of the queue by itself) and is how a waiting
--    person learns they've been answered.
-- ────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.peer_state()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_uid     uuid := auth.uid();
  v_request jsonb;
  v_chat_id uuid;
  v_idle    uuid;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('request', NULL, 'chat', NULL);
  END IF;

  UPDATE public.support_requests
     SET status = 'expired'
   WHERE user_id = v_uid AND status = 'open' AND expires_at <= now();

  UPDATE public.support_requests
     SET last_seen_at = now()
   WHERE user_id = v_uid AND status = 'open';

  -- A room nobody has written in for two hours closes itself.
  FOR v_idle IN
    UPDATE public.support_chats
       SET status = 'ended', ended_at = now()
     WHERE status = 'active'
       AND v_uid IN (seeker_id, supporter_id)
       AND last_activity_at < now() - interval '2 hours'
    RETURNING id
  LOOP
    INSERT INTO public.support_messages (chat_id, sender_role, content)
    VALUES (v_idle, 'system', 'ended:idle');
  END LOOP;

  SELECT jsonb_build_object(
           'id', r.id, 'topic', r.topic, 'lang', r.lang,
           'created_at', r.created_at, 'expires_at', r.expires_at,
           -- server-side remaining time, so the countdown doesn't
           -- depend on the visitor's clock being right
           'seconds_left', greatest(0, extract(epoch FROM (r.expires_at - now())))::int)
    INTO v_request
    FROM public.support_requests r
   WHERE r.user_id = v_uid AND r.status = 'open'
   LIMIT 1;

  SELECT c.id INTO v_chat_id
    FROM public.support_chats c
   WHERE c.status = 'active' AND v_uid IN (c.seeker_id, c.supporter_id)
   ORDER BY c.created_at DESC
   LIMIT 1;

  RETURN jsonb_build_object(
    'request', v_request,
    'chat',    CASE WHEN v_chat_id IS NULL THEN NULL
                    ELSE public._peer_chat_json(v_chat_id, v_uid) END
  );
END;
$$;


-- ────────────────────────────────────────────────────────────────
-- 5. peer_create_request / peer_cancel_request
--    Error messages are short codes the page maps to copy:
--    auth_required | blocked | already_in_chat | rate_limited
-- ────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.peer_create_request(p_topic text, p_lang text DEFAULT 'en')
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_uid   uuid := auth.uid();
  v_ip    inet := public._peer_client_ip();
  v_topic text := lower(coalesce(p_topic, ''));
  v_lang  text := lower(coalesce(p_lang, ''));
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'auth_required' USING errcode = '28000'; END IF;
  IF public.is_blocked(v_uid, NULL, v_ip) THEN
    RAISE EXCEPTION 'blocked' USING errcode = '42501';
  END IF;

  IF v_topic NOT IN ('just_talk','lonely','anxious','sad','tired','angry','numb','loss',
                'overwhelmed','scared','heartbreak','family','work_study',
                'self_doubt','cant_sleep','good_news') THEN
    v_topic := 'just_talk';
  END IF;
  IF v_lang NOT IN ('en','ru','uk') THEN v_lang := 'en'; END IF;

  IF EXISTS (SELECT 1 FROM public.support_chats
              WHERE status = 'active' AND v_uid IN (seeker_id, supporter_id)) THEN
    RAISE EXCEPTION 'already_in_chat';
  END IF;

  UPDATE public.support_requests
     SET status = 'expired'
   WHERE user_id = v_uid AND status = 'open' AND expires_at <= now();

  IF EXISTS (SELECT 1 FROM public.support_requests WHERE user_id = v_uid AND status = 'open') THEN
    UPDATE public.support_requests
       SET topic = v_topic, lang = v_lang, last_seen_at = now()
     WHERE user_id = v_uid AND status = 'open';
    RETURN public.peer_state();
  END IF;

  IF (SELECT count(*) FROM public.support_requests
       WHERE user_id = v_uid AND created_at > now() - interval '1 hour') >= 12 THEN
    RAISE EXCEPTION 'rate_limited';
  END IF;

  INSERT INTO public.support_requests (user_id, topic, lang, anon_ip)
  VALUES (v_uid, v_topic, v_lang, v_ip);

  RETURN public.peer_state();
END;
$$;

CREATE OR REPLACE FUNCTION public.peer_cancel_request()
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
BEGIN
  IF auth.uid() IS NULL THEN RETURN false; END IF;
  UPDATE public.support_requests
     SET status = 'cancelled'
   WHERE user_id = auth.uid() AND status = 'open';
  RETURN true;
END;
$$;


-- ────────────────────────────────────────────────────────────────
-- 6. peer_list_requests() — the queue, with authors stripped.
--    Open to signed-out visitors too, so the page can show who's
--    waiting before it creates a guest session for anyone.
-- ────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.peer_list_requests()
RETURNS TABLE (id uuid, topic text, lang text, created_at timestamptz)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
  SELECT r.id, r.topic, r.lang, r.created_at
    FROM public.support_requests r
   WHERE r.status = 'open'
     AND r.expires_at > now()
     AND r.last_seen_at > now() - interval '90 seconds'
     AND (auth.uid() IS NULL OR r.user_id <> auth.uid())
     AND NOT EXISTS (
           SELECT 1 FROM public.peer_blocks b
            WHERE auth.uid() IS NOT NULL
              AND (   (b.blocker_id = auth.uid() AND b.blocked_id = r.user_id)
                   OR (b.blocker_id = r.user_id  AND b.blocked_id = auth.uid())))
   ORDER BY r.created_at ASC
   LIMIT 30;
$$;


-- ────────────────────────────────────────────────────────────────
-- 7. peer_accept_request() — "I'm here". Row lock = one winner.
--    Extra codes: request_gone | own_request
-- ────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.peer_accept_request(p_request uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_uid     uuid := auth.uid();
  v_ip      inet := public._peer_client_ip();
  v_req     public.support_requests%ROWTYPE;
  v_chat_id uuid;
  v_a       int;
  v_b       int;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'auth_required' USING errcode = '28000'; END IF;
  IF public.is_blocked(v_uid, NULL, v_ip) THEN
    RAISE EXCEPTION 'blocked' USING errcode = '42501';
  END IF;

  IF EXISTS (SELECT 1 FROM public.support_chats
              WHERE status = 'active' AND v_uid IN (seeker_id, supporter_id)) THEN
    RAISE EXCEPTION 'already_in_chat';
  END IF;

  IF (SELECT count(*) FROM public.support_chats
       WHERE supporter_id = v_uid AND created_at > now() - interval '1 hour') >= 10 THEN
    RAISE EXCEPTION 'rate_limited';
  END IF;

  SELECT * INTO v_req FROM public.support_requests WHERE id = p_request FOR UPDATE;

  IF NOT FOUND
     OR v_req.status <> 'open'
     OR v_req.expires_at <= now()
     OR v_req.last_seen_at < now() - interval '90 seconds' THEN
    RAISE EXCEPTION 'request_gone';
  END IF;
  IF v_req.user_id = v_uid THEN RAISE EXCEPTION 'own_request'; END IF;

  IF EXISTS (SELECT 1 FROM public.peer_blocks b
              WHERE (b.blocker_id = v_uid AND b.blocked_id = v_req.user_id)
                 OR (b.blocker_id = v_req.user_id AND b.blocked_id = v_uid))
     OR EXISTS (SELECT 1 FROM public.support_chats
                 WHERE status = 'active' AND v_req.user_id IN (seeker_id, supporter_id)) THEN
    RAISE EXCEPTION 'request_gone';
  END IF;

  -- Answering someone withdraws my own ask, if I had one.
  UPDATE public.support_requests
     SET status = 'cancelled'
   WHERE user_id = v_uid AND status = 'open';

  v_a := floor(random() * 12)::int;
  v_b := (v_a + 1 + floor(random() * 11)::int) % 12;

  INSERT INTO public.support_chats
    (request_id, seeker_id, supporter_id, seeker_alias, supporter_alias,
     topic, seeker_ip, supporter_ip)
  VALUES
    (v_req.id, v_req.user_id, v_uid, v_a, v_b, v_req.topic, v_req.anon_ip, v_ip)
  RETURNING id INTO v_chat_id;

  UPDATE public.support_requests SET status = 'matched' WHERE id = v_req.id;

  INSERT INTO public.support_messages (chat_id, sender_role, content)
  VALUES (v_chat_id, 'system', 'joined');

  RETURN public._peer_chat_json(v_chat_id, v_uid);
END;
$$;


-- ────────────────────────────────────────────────────────────────
-- 8. peer_send_message()
--    Text only. Links and @handles are refused: the room is for
--    being heard, not for moving a stranger to another platform.
--    Codes: not_found | chat_ended | empty | too_long |
--           links_not_allowed | rate_limited
-- ────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.peer_send_message(p_chat uuid, p_content text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_uid  uuid := auth.uid();
  v_chat public.support_chats%ROWTYPE;
  v_role text;
  v_text text := btrim(coalesce(p_content, ''));
  v_id   bigint;
  v_at   timestamptz;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'auth_required' USING errcode = '28000'; END IF;

  SELECT * INTO v_chat FROM public.support_chats WHERE id = p_chat;
  IF NOT FOUND OR v_uid NOT IN (v_chat.seeker_id, v_chat.supporter_id) THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  IF v_chat.status <> 'active' THEN RAISE EXCEPTION 'chat_ended'; END IF;

  IF char_length(v_text) = 0    THEN RAISE EXCEPTION 'empty';    END IF;
  IF char_length(v_text) > 1000 THEN RAISE EXCEPTION 'too_long'; END IF;

  IF v_text ~* '(https?://|www\.|t\.me/|@[a-z0-9_]{4,}|[a-z0-9-]+\.(com|net|org|ru|ua|me|io|gg|app|co|xyz)(/|\s|$))' THEN
    RAISE EXCEPTION 'links_not_allowed';
  END IF;

  v_role := CASE WHEN v_chat.seeker_id = v_uid THEN 'seeker' ELSE 'supporter' END;

  IF (SELECT count(*) FROM public.support_messages
       WHERE chat_id = p_chat AND sender_role = v_role
         AND created_at > now() - interval '20 seconds') >= 12 THEN
    RAISE EXCEPTION 'rate_limited';
  END IF;

  INSERT INTO public.support_messages (chat_id, sender_role, content)
  VALUES (p_chat, v_role, v_text)
  RETURNING id, created_at INTO v_id, v_at;

  UPDATE public.support_chats SET last_activity_at = now() WHERE id = p_chat;

  RETURN jsonb_build_object('id', v_id, 'created_at', v_at);
END;
$$;


-- ────────────────────────────────────────────────────────────────
-- 9. peer_end_chat() / peer_report_chat()
--    Either side may end at any time. p_block also makes sure the
--    two are never matched again. A report always blocks + ends, and
--    is the ONLY thing that lets a moderator read the room.
-- ────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.peer_end_chat(p_chat uuid, p_block boolean DEFAULT false)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_uid  uuid := auth.uid();
  v_chat public.support_chats%ROWTYPE;
  v_peer uuid;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'auth_required' USING errcode = '28000'; END IF;

  SELECT * INTO v_chat FROM public.support_chats WHERE id = p_chat FOR UPDATE;
  IF NOT FOUND OR v_uid NOT IN (v_chat.seeker_id, v_chat.supporter_id) THEN
    RAISE EXCEPTION 'not_found';
  END IF;

  v_peer := CASE WHEN v_chat.seeker_id = v_uid THEN v_chat.supporter_id ELSE v_chat.seeker_id END;

  IF p_block THEN
    INSERT INTO public.peer_blocks (blocker_id, blocked_id)
    VALUES (v_uid, v_peer)
    ON CONFLICT DO NOTHING;
  END IF;

  IF v_chat.status = 'active' THEN
    UPDATE public.support_chats
       SET status = 'ended', ended_at = now(), ended_by = v_uid
     WHERE id = p_chat;
    INSERT INTO public.support_messages (chat_id, sender_role, content)
    VALUES (p_chat, 'system',
            'ended:' || CASE WHEN v_chat.seeker_id = v_uid THEN 'seeker' ELSE 'supporter' END);
  END IF;

  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public.peer_report_chat(p_chat uuid, p_reason text DEFAULT NULL)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_uid uuid := auth.uid();
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'auth_required' USING errcode = '28000'; END IF;
  IF NOT public._peer_is_participant(p_chat) THEN RAISE EXCEPTION 'not_found'; END IF;

  UPDATE public.support_chats
     SET reported_at   = now(),
         reported_by   = v_uid,
         report_reason = left(coalesce(p_reason, 'other'), 60)
   WHERE id = p_chat AND reported_at IS NULL;

  RETURN public.peer_end_chat(p_chat, true);
END;
$$;


-- ────────────────────────────────────────────────────────────────
-- 10. Moderation — reported rooms only.
-- ────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_peer_reports()
RETURNS TABLE (
  chat_id uuid, reported_at timestamptz, report_reason text, reporter_role text,
  topic text, created_at timestamptz, ended_at timestamptz,
  seeker_id uuid, supporter_id uuid, seeker_ip inet, supporter_ip inet
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
  SELECT c.id, c.reported_at, c.report_reason,
         CASE WHEN c.reported_by = c.seeker_id THEN 'seeker' ELSE 'supporter' END,
         c.topic, c.created_at, c.ended_at,
         c.seeker_id, c.supporter_id, c.seeker_ip, c.supporter_ip
    FROM public.support_chats c
   WHERE c.reported_at IS NOT NULL AND public.is_admin()
   ORDER BY c.reported_at DESC
   LIMIT 200;
$$;

CREATE OR REPLACE FUNCTION public.admin_peer_messages(p_chat uuid)
RETURNS TABLE (id bigint, sender_role text, content text, created_at timestamptz)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
  SELECT m.id, m.sender_role, m.content, m.created_at
    FROM public.support_messages m
    JOIN public.support_chats c ON c.id = m.chat_id
   WHERE m.chat_id = p_chat
     AND c.reported_at IS NOT NULL
     AND public.is_admin()
   ORDER BY m.id;
$$;


-- ────────────────────────────────────────────────────────────────
-- 11. Function grants
-- ────────────────────────────────────────────────────────────────
REVOKE ALL ON FUNCTION public.peer_state()                         FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.peer_create_request(text, text)      FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.peer_cancel_request()                FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.peer_accept_request(uuid)            FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.peer_send_message(uuid, text)        FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.peer_end_chat(uuid, boolean)         FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.peer_report_chat(uuid, text)         FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_peer_reports()                 FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_peer_messages(uuid)            FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.peer_list_requests()                 FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.peer_state()                      TO authenticated;
GRANT EXECUTE ON FUNCTION public.peer_create_request(text, text)   TO authenticated;
GRANT EXECUTE ON FUNCTION public.peer_cancel_request()             TO authenticated;
GRANT EXECUTE ON FUNCTION public.peer_accept_request(uuid)         TO authenticated;
GRANT EXECUTE ON FUNCTION public.peer_send_message(uuid, text)     TO authenticated;
GRANT EXECUTE ON FUNCTION public.peer_end_chat(uuid, boolean)      TO authenticated;
GRANT EXECUTE ON FUNCTION public.peer_report_chat(uuid, text)      TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_peer_reports()              TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_peer_messages(uuid)         TO authenticated;
GRANT EXECUTE ON FUNCTION public.peer_list_requests()              TO anon, authenticated;


-- ────────────────────────────────────────────────────────────────
-- 12. Realtime: the waiting tab watches its request, the room
--     watches its messages.
-- ────────────────────────────────────────────────────────────────
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime' AND tablename = 'support_messages'
  ) THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.support_messages';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime' AND tablename = 'support_requests'
  ) THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.support_requests';
  END IF;
EXCEPTION WHEN OTHERS THEN
  -- ignore — the page falls back to polling peer_state() if the
  -- publication is missing; tables can be added in the Dashboard.
  NULL;
END $$;


-- ────────────────────────────────────────────────────────────────
-- 13. Retention. Nothing here is meant to last:
--       • ended rooms (and their messages) go after 3 days,
--       • reported rooms are kept 30 days for moderation,
--       • guest sign-ins older than 30 days are removed.
-- ────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.peer_gc()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
BEGIN
  UPDATE public.support_requests
     SET status = 'expired'
   WHERE status = 'open'
     AND (expires_at <= now() OR last_seen_at < now() - interval '10 minutes');

  UPDATE public.support_chats
     SET status = 'ended', ended_at = now()
   WHERE status = 'active' AND last_activity_at < now() - interval '2 hours';

  DELETE FROM public.support_chats
   WHERE status = 'ended' AND reported_at IS NULL
     AND ended_at < now() - interval '3 days';

  DELETE FROM public.support_chats
   WHERE reported_at IS NOT NULL AND reported_at < now() - interval '30 days';

  DELETE FROM public.support_requests
   WHERE status <> 'open' AND created_at < now() - interval '3 days';

  BEGIN
    DELETE FROM auth.users
     WHERE is_anonymous IS TRUE AND created_at < now() - interval '30 days';
  EXCEPTION WHEN OTHERS THEN
    NULL;
  END;
END;
$$;

REVOKE ALL ON FUNCTION public.peer_gc() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.peer_gc() TO service_role;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.schedule(
      'peer-support-gc', '23 * * * *',
      $cron$ SELECT public.peer_gc(); $cron$
    );
  END IF;
EXCEPTION WHEN OTHERS THEN
  NULL;
END $$;
