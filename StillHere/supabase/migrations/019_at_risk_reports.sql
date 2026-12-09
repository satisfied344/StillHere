-- =============================================================
-- 019_at_risk_reports.sql
--
-- "Someone may be at risk" reports.
--
-- Before: every report was the same. A handful of worried readers
-- reporting a post where someone talks about wanting to die pushed
-- it to 'shadow' (weight ≥ 5) or 'hidden' (≥ 10), silencing the very
-- person asking for help.
--
-- Now submit_report() accepts p_reason = 'at_risk':
--   • weight 0, and at_risk rows are excluded from report_count /
--     report_weight, so the post is NEVER downranked or hidden by them;
--   • the author (if they have an account) gets one quiet
--     'care_check' notification with crisis lines, at most once per
--     24 h however many people report;
--   • admins see these posts / comments in admin_at_risk_list() and
--     can mark them seen with admin_at_risk_resolve().
-- Every other reason behaves exactly as in 003.
--
-- Idempotent / safe to re-run.
-- =============================================================

-- ────────────────────────────────────────────────────────────────
-- 1. submit_report — 003 version + the at_risk branch
-- ────────────────────────────────────────────────────────────────
create or replace function public.submit_report(
  p_target_type text,
  p_target_id   uuid,
  p_reason      text         default null,
  p_fingerprint text         default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid            uuid    := auth.uid();
  v_age_days       numeric;
  v_weight         numeric;
  v_total_count    int;
  v_total_weight   numeric;
  v_current_state  text;
  v_new_state      text;
  v_table          text;
  v_is_admin       boolean := false;
  v_should_review  boolean := false;
  v_author         uuid;
  v_post_id        uuid;
  v_comment_id     uuid;
  v_notified       boolean := false;
begin
  if p_target_type not in ('post','comment') then
    raise exception 'invalid target_type';
  end if;

  -- ── "someone may be at risk": care, not punishment ─────────────
  if p_reason = 'at_risk' then
    if p_target_type = 'post' then
      select p.user_id, p.id into v_author, v_post_id
        from public.posts p where p.id = p_target_id;
      v_comment_id := null;
    else
      select c.user_id, c.post_id, c.id into v_author, v_post_id, v_comment_id
        from public.comments c where c.id = p_target_id;
    end if;
    if v_post_id is null then
      return jsonb_build_object('ok', false, 'error', 'not_found');
    end if;

    begin
      insert into public.reports (target_type, target_id, reporter_id, reporter_fp, reason, weight)
      values (p_target_type, p_target_id, v_uid, p_fingerprint, 'at_risk', 0);
    exception when unique_violation then
      return jsonb_build_object('ok', false, 'error', 'already_reported');
    end;

    -- One gentle note per author per day, never to yourself.
    if v_author is not null
       and v_author is distinct from v_uid
       and not exists (
         select 1 from public.notifications n
          where n.user_id = v_author
            and n.type = 'care_check'
            and n.created_at > now() - interval '24 hours')
    then
      insert into public.notifications
        (user_id, actor_id, type, target_post_id, target_comment_id, preview)
      values
        (v_author, null, 'care_check', v_post_id, v_comment_id, null);
      v_notified := true;
    end if;

    return jsonb_build_object(
      'ok',              true,
      'at_risk',         true,
      'author_notified', v_notified,
      'should_review',   false
    );
  end if;

  -- ── every other reason: unchanged from 003 ─────────────────────
  if v_uid is null then
    v_weight := 0.5;
  else
    select extract(epoch from (now() - created_at)) / 86400
      into v_age_days from auth.users where id = v_uid;
    if v_age_days is null then v_weight := 1;
    elsif v_age_days < 7 then v_weight := 1;
    else                      v_weight := 2;
    end if;

    select exists(select 1 from public.admin_roles where user_id = v_uid) into v_is_admin;
    if v_is_admin then v_weight := 5; end if;
  end if;

  begin
    insert into public.reports (target_type, target_id, reporter_id, reporter_fp, reason, weight)
    values (p_target_type, p_target_id, v_uid, p_fingerprint, p_reason, v_weight);
  exception when unique_violation then
    return jsonb_build_object('ok', false, 'error', 'already_reported');
  end;

  if p_target_type = 'post' then v_table := 'posts'; else v_table := 'comments'; end if;

  -- at_risk rows never count towards the escalation ladder.
  execute format(
    'update public.%I
        set report_count  = (select count(*)::int from public.reports
                              where target_type = %L and target_id = $1
                                and reason is distinct from ''at_risk''),
            report_weight = (select coalesce(sum(weight),0) from public.reports
                              where target_type = %L and target_id = $1
                                and reason is distinct from ''at_risk'')
      where id = $1
      returning report_count, report_weight, moderation_state',
    v_table, p_target_type, p_target_type
  )
  into v_total_count, v_total_weight, v_current_state
  using p_target_id;

  v_new_state := v_current_state;
  if v_current_state = 'active' and v_total_weight >= 2 then
    v_new_state := 'ai_reviewing';
  end if;
  if v_total_weight >= 5 and v_current_state in ('active','ai_reviewing') then
    v_new_state := 'shadow';
  end if;
  if v_total_weight >= 10 and v_current_state not in ('removed','pending_manual') then
    v_new_state := 'hidden';
  end if;

  if v_new_state <> v_current_state then
    execute format(
      'update public.%I set moderation_state = $1 where id = $2',
      v_table
    ) using v_new_state, p_target_id;
  end if;

  v_should_review := (v_total_weight >= 2)
                    and v_new_state not in ('removed','pending_manual');

  return jsonb_build_object(
    'ok',             true,
    'weight_added',   v_weight,
    'total_weight',   v_total_weight,
    'total_count',    v_total_count,
    'new_state',      v_new_state,
    'should_review',  v_should_review
  );
end $$;

grant execute on function public.submit_report(text, uuid, text, text)
  to authenticated, anon;


-- ────────────────────────────────────────────────────────────────
-- 2. Admin: what was flagged "may be at risk"
-- ────────────────────────────────────────────────────────────────
create or replace function public.admin_at_risk_list()
returns table (
  target_type      text,
  target_id        uuid,
  post_id          uuid,
  title            text,
  content          text,
  created_at       timestamptz,
  author_id        uuid,
  moderation_state text,
  flags            int,
  last_flagged_at  timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  with r as (
    select target_type, target_id, count(*)::int as flags, max(created_at) as last_at
      from public.reports
     where reason = 'at_risk'
     group by target_type, target_id
  )
  select 'post'::text, p.id, p.id, p.title, p.content, p.created_at, p.user_id,
         p.moderation_state, r.flags, r.last_at
    from r join public.posts p on r.target_type = 'post' and p.id = r.target_id
   where public.is_admin()
  union all
  select 'comment'::text, c.id, c.post_id, null::text, c.content, c.created_at, c.user_id,
         c.moderation_state, r.flags, r.last_at
    from r join public.comments c on r.target_type = 'comment' and c.id = r.target_id
   where public.is_admin()
  order by 10 desc
  limit 200;
$$;

-- "Seen it": drop the at_risk flags for one target. They carry no
-- weight, so this changes nothing about the post's visibility.
create or replace function public.admin_at_risk_resolve(p_target_type text, p_target_id uuid)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_n int;
begin
  if not public.is_admin() then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  delete from public.reports
   where reason = 'at_risk'
     and target_type = p_target_type
     and target_id = p_target_id;
  get diagnostics v_n = row_count;
  return v_n;
end $$;

revoke all on function public.admin_at_risk_list()                from public, anon;
revoke all on function public.admin_at_risk_resolve(text, uuid)   from public, anon;
grant execute on function public.admin_at_risk_list()              to authenticated;
grant execute on function public.admin_at_risk_resolve(text, uuid) to authenticated;
