-- Lets a person on the allowed list email themselves their first setup link from
-- the sign-in page. Run once, by hand, after 20270101200000_admin_passkeys.sql
-- and before deploying the code that uses it. It only adds one function.

begin;

-- Saves an emailed link and logs it. Returns the log entry's id, or null when no
-- email should go out:
-- - the owner never gets one: their access comes from the owner script only;
-- - nor does anyone with a passkey, so a stolen inbox can't get past it;
-- - a link that still works is left alone, so a stranger typing in someone's
--   address can't cancel it;
-- - five a day per person, so a stranger can't flood an inbox.
create function public.admin_email_setup_link(
  p_email text, p_link_hash text, p_owner text, p_ip text, p_device text
) returns bigint language plpgsql set search_path = '' as $$
declare
  entry bigint;
begin
  perform pg_advisory_xact_lock(hashtext('admin-person:' || p_email));
  delete from public.admin_setup_links where email = p_email and expires_at <= clock_timestamp();
  if p_email = p_owner
    or exists (select 1 from public.admin_passkeys where email = p_email)
    or exists (select 1 from public.admin_setup_links where email = p_email)
    or (select count(*) from public.admin_log
        where email = p_email and event = 'setup link emailed' and at > clock_timestamp() - interval '24 hours') >= 5 then
    return null;
  end if;
  insert into public.admin_setup_links (token_hash, email, created_by, expires_at)
    values (p_link_hash, p_email, 'email', clock_timestamp() + interval '15 minutes');
  insert into public.admin_log (event, email, ip, device) values ('setup link emailed', p_email, p_ip, p_device)
    returning id into entry;
  return entry;
end $$;

do $$
declare
  who text;
begin
  for who in select 'public' union all select quote_ident(rolname) from pg_roles where rolname in ('anon', 'authenticated', 'service_role') loop
    execute format('revoke all on function public.admin_email_setup_link from %s', who);
  end loop;
end $$;

commit;
