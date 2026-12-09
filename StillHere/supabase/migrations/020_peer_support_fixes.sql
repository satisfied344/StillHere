-- =============================================================
-- 020_peer_support_fixes.sql
--
-- 1. An ask now stays open for 5 minutes instead of 3.
-- 2. peer_accept_request(): take a per-user lock on BOTH people before
--    checking "already in a room". Before, if A answered B's ask at the
--    same moment B answered someone else's, B could end up in two rooms.
-- 3. Private-support guests (Supabase anonymous sign-ins) can't post or
--    comment through the API with their guest token. Signed-out
--    anonymous posting is unchanged; this only stops a guest session
--    from creating rows tied to a user that has no profile.
--
-- Idempotent / safe to re-run.
-- =============================================================

-- ── 1. 5-minute asks ─────────────────────────────────────────────
ALTER TABLE public.support_requests
  ALTER COLUMN expires_at SET DEFAULT now() + interval '5 minutes';


-- ── 2. One room per person, even under a race ───────────────────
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
  v_owner   uuid;
  v_chat_id uuid;
  v_a       int;
  v_b       int;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'auth_required' USING errcode = '28000'; END IF;
  IF public.is_blocked(v_uid, NULL, v_ip) THEN
    RAISE EXCEPTION 'blocked' USING errcode = '42501';
  END IF;

  SELECT user_id INTO v_owner FROM public.support_requests WHERE id = p_request;
  IF v_owner IS NULL THEN RAISE EXCEPTION 'request_gone'; END IF;
  IF v_owner = v_uid THEN RAISE EXCEPTION 'own_request'; END IF;

  -- Lock both people, always in the same order (no deadlocks). Every
  -- accept involving either of them now runs one at a time, so the
  -- "already in a room" checks below can't be raced.
  PERFORM pg_advisory_xact_lock(hashtextextended('peer:' || least(v_uid, v_owner)::text, 0));
  PERFORM pg_advisory_xact_lock(hashtextextended('peer:' || greatest(v_uid, v_owner)::text, 0));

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

REVOKE ALL ON FUNCTION public.peer_accept_request(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.peer_accept_request(uuid) TO authenticated;


-- ── 3. Guest sessions can't post or comment ─────────────────────
-- RESTRICTIVE: combined with AND on top of the existing insert
-- policies, so it can only narrow who may insert, never widen it.
DROP POLICY IF EXISTS posts_insert_not_guest ON public.posts;
CREATE POLICY posts_insert_not_guest
  ON public.posts AS RESTRICTIVE FOR INSERT TO authenticated
  WITH CHECK (coalesce((auth.jwt() ->> 'is_anonymous')::boolean, false) = false);

DROP POLICY IF EXISTS comments_insert_not_guest ON public.comments;
CREATE POLICY comments_insert_not_guest
  ON public.comments AS RESTRICTIVE FOR INSERT TO authenticated
  WITH CHECK (coalesce((auth.jwt() ->> 'is_anonymous')::boolean, false) = false);
