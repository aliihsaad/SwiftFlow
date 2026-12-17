-- Keep automatic Instagram token renewal running when the health sweep's view
-- of a token is wrong or its expiry is unknown.
--
-- The previous claim skipped any account whose metadata.token_health was
-- 'invalid' or whose token_expires_at was NULL. The token-health-sweep set
-- both for every Instagram Login account (graph.instagram.com does not serve
-- debug_token), so no account was ever renewed and tokens expired silently.
--
-- Now:
--   * token_health no longer gates renewal. It is advisory, written by the
--     sweep and by manual verification.
--   * An unknown expiry (NULL) is claimed immediately. A successful refresh
--     records the real expiry.
--   * Renewal stops only on the worker's own verdict, reconnect_required, which
--     it sets (and alerts on) when Meta permanently rejects a refresh.
--     token_refresh_next_at still spaces out retries.
--
-- Mirrored in isInstagramTokenRefreshDue
-- (supabase/functions/_shared/instagram-token-refresh-policy.ts).

create or replace function public.claim_due_instagram_token_refreshes(
    p_claim_token uuid,
    p_limit integer default 20,
    p_stale_after_minutes integer default 30,
    p_renewal_window_days integer default 14
)
returns setof public.social_accounts
language plpgsql
security definer
set search_path = ''
as $$
begin
    if p_claim_token is null then
        raise exception 'p_claim_token is required';
    end if;

    return query
    with due as (
        select sa.id
        from public.social_accounts sa
        where sa.platform = 'instagram'
          and sa.access_token is not null
          and (
              sa.token_expires_at is null
              or (
                  sa.token_expires_at > now()
                  and sa.token_expires_at <= now() + ((p_renewal_window_days || ' days')::interval)
              )
          )
          and (
              sa.metadata->>'reconnect_required' is null
              or sa.metadata->>'reconnect_required' = 'false'
          )
          and (
              sa.refresh_claim_token is null
              or sa.refresh_claimed_at is null
              or sa.refresh_claimed_at <= now() - make_interval(mins => greatest(coalesce(p_stale_after_minutes, 30), 1))
          )
          and (
              sa.metadata->>'token_refresh_next_at' is null
              or (sa.metadata->>'token_refresh_next_at')::timestamptz <= now()
          )
        order by sa.token_expires_at asc nulls last
        limit least(greatest(coalesce(p_limit, 1), 1), 100)
        for update skip locked
    )
    update public.social_accounts target
    set refresh_claim_token = p_claim_token,
        refresh_claimed_at = now(),
        updated_at = now()
    from due
    where target.id = due.id
    returning target.*;
end;
$$;

revoke all on function public.claim_due_instagram_token_refreshes(uuid, integer, integer, integer)
  from public, anon, authenticated;
grant execute on function public.claim_due_instagram_token_refreshes(uuid, integer, integer, integer)
  to service_role;
