-- Passkey sign-in for /admin. Run once, by hand, before deploying the code that
-- uses it. It only adds tables and functions, so the shop is unaffected.
--
-- Only the API's own database role (the tables' owner) can touch these. Row
-- level security is on with no policies, and Supabase's anon, authenticated and
-- service_role get nothing. Tokens are stored as SHA-256 hashes, never as
-- themselves.

begin;

create table public.admin_passkeys (
  id text primary key,
  email text not null,
  public_key text not null,
  counter bigint not null default 0,
  transports text[] not null default '{}',
  label text not null,
  created_at timestamptz not null default clock_timestamp(),
  last_used_at timestamptz
);
create index admin_passkeys_email on public.admin_passkeys (email);

create table public.admin_sessions (
  token_hash text primary key,
  email text not null,
  -- Removing a passkey ends every session it started. Null means a password
  -- sign-in, which can never change who has access.
  passkey_id text references public.admin_passkeys (id) on delete cascade,
  created_at timestamptz not null default clock_timestamp(),
  last_seen_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null default clock_timestamp() + interval '12 hours'
);
create index admin_sessions_passkey on public.admin_sessions (passkey_id);

create table public.admin_setup_links (
  token_hash text primary key,
  -- One live link per person.
  email text not null unique,
  created_by text not null,
  created_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null default clock_timestamp() + interval '24 hours'
);

create table public.admin_challenges (
  id text primary key,
  challenge text not null,
  -- 'login', or the hash of the setup link or session that asked.
  purpose text not null,
  ip text not null,
  created_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null default clock_timestamp() + interval '5 minutes'
);

create table public.admin_log (
  id bigint generated always as identity primary key,
  at timestamptz not null default clock_timestamp(),
  event text not null,
  email text,
  ip text not null,
  device text not null,
  device_hash text,
  new_device boolean not null default false,
  -- Marks the lockout that emailed the owner, so the next email waits an hour.
  alerted boolean not null default false
);
create index admin_log_ip on public.admin_log (ip, event, at);
create index admin_log_device on public.admin_log (email, device_hash);
create index admin_log_at on public.admin_log (at);

create table public.admin_lockouts (
  ip text primary key,
  blocked_until timestamptz not null
);

-- The functions below check and act in one step. Everything that changes one
-- person's access takes the same lock first, so two changes can never overlap,
-- and only then checks who is asking. Times come from clock_timestamp(), because
-- now() stands still while a transaction waits for a lock.

-- Who is acting, when a session is strong enough to change access: an allowed
-- person's passkey sign-in from the last 10 minutes that is still live. Null
-- otherwise.
create function public.admin_acting_email(p_session_hash text, p_allowed text[])
returns text language sql set search_path = '' as $$
  select email from public.admin_sessions
  where token_hash = p_session_hash and passkey_id is not null and email = any (p_allowed)
    and expires_at > clock_timestamp() and last_seen_at > clock_timestamp() - interval '30 minutes'
    and created_at > clock_timestamp() - interval '10 minutes'
  for share;
$$;

-- Starts a session and logs it. Returns 'new' or 'known' for the device, or null
-- when the passkey is gone or its counter went backwards (a copied passkey).
create function public.admin_start_session(
  p_token_hash text, p_old_token_hash text, p_email text, p_passkey_id text, p_counter bigint,
  p_ip text, p_device text, p_device_hash text
) returns text language plpgsql set search_path = '' as $$
declare
  is_new boolean;
begin
  perform pg_advisory_xact_lock(hashtext('admin-person:' || p_email));
  if p_passkey_id is not null then
    update public.admin_passkeys set counter = coalesce(p_counter, counter), last_used_at = clock_timestamp()
      where id = p_passkey_id and email = p_email
        and (p_counter is null or p_counter > counter or (p_counter = 0 and counter = 0));
    if not found then
      return null;
    end if;
  end if;
  delete from public.admin_sessions where token_hash = p_old_token_hash or expires_at < clock_timestamp();
  insert into public.admin_sessions (token_hash, email, passkey_id) values (p_token_hash, p_email, p_passkey_id);
  is_new := not exists (select 1 from public.admin_log where email = p_email and device_hash = p_device_hash);
  insert into public.admin_log (event, email, ip, device, device_hash, new_device) values (
    case when p_passkey_id is null then 'signed in with the password' else 'signed in' end,
    p_email, p_ip, p_device, p_device_hash, is_new);
  return case when is_new then 'new' else 'known' end;
end $$;

-- Saves a passkey for the holder of a setup link (spending the link) or for
-- someone with a recent passkey sign-in. False when neither holds any more.
create function public.admin_add_passkey(
  p_id text, p_email text, p_public_key text, p_counter bigint, p_transports text[], p_label text,
  p_link_hash text, p_session_hash text, p_allowed text[], p_ip text, p_device text
) returns boolean language plpgsql set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(hashtext('admin-person:' || p_email));
  if p_email <> all (p_allowed) then
    return false;
  end if;
  if p_link_hash is not null then
    delete from public.admin_setup_links where token_hash = p_link_hash and email = p_email and expires_at > clock_timestamp();
    if not found then
      return false;
    end if;
  elsif public.admin_acting_email(p_session_hash, p_allowed) is distinct from p_email then
    return false;
  end if;
  insert into public.admin_passkeys (id, email, public_key, counter, transports, label)
    values (p_id, p_email, p_public_key, p_counter, p_transports, p_label);
  insert into public.admin_log (event, email, ip, device) values ('passkey added', p_email, p_ip, p_device);
  return true;
end $$;

-- Makes a one-time setup link, for the owner only. The person's older link ends
-- in the same step, and with p_reset so do their passkeys and sessions.
create function public.admin_create_setup_link(
  p_email text, p_link_hash text, p_reset boolean, p_session_hash text, p_owner text, p_ip text, p_device text
) returns boolean language plpgsql set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(hashtext('admin-person:' || p_email));
  if public.admin_acting_email(p_session_hash, array[p_owner]) is null or (p_reset and p_email = p_owner) then
    return false;
  end if;
  if p_reset then
    delete from public.admin_passkeys where email = p_email;
    delete from public.admin_sessions where email = p_email;
    insert into public.admin_log (event, email, ip, device) values ('access reset', p_email, p_ip, p_device);
  end if;
  delete from public.admin_setup_links where email = p_email;
  insert into public.admin_setup_links (token_hash, email, created_by) values (p_link_hash, p_email, p_owner);
  insert into public.admin_log (event, email, ip, device) values ('setup link created', p_email, p_ip, p_device);
  return true;
end $$;

-- Removes one passkey and its sessions, for its holder or the owner, and never
-- the one they signed in with. Two devices removing each other at once leave one.
create function public.admin_remove_passkey(
  p_id text, p_email text, p_session_hash text, p_allowed text[], p_owner text, p_ip text, p_device text
) returns boolean language plpgsql set search_path = '' as $$
declare
  actor text;
begin
  perform pg_advisory_xact_lock(hashtext('admin-person:' || p_email));
  actor := public.admin_acting_email(p_session_hash, p_allowed);
  if actor is null or actor not in (p_email, p_owner) then
    return false;
  end if;
  delete from public.admin_passkeys where id = p_id and email = p_email
    and id not in (select passkey_id from public.admin_sessions where token_hash = p_session_hash and passkey_id is not null);
  if not found then
    return false;
  end if;
  insert into public.admin_log (event, email, ip, device) values ('passkey removed', p_email, p_ip, p_device);
  return true;
end $$;

-- Logs a failed sign-in. The fifth within 15 minutes blocks the address for 15
-- minutes. Returns true when the owner should be told, at most once an hour
-- however many addresses an attacker uses. Failures while blocked aren't logged.
create function public.admin_record_failure(p_email text, p_ip text, p_device text)
returns boolean language plpgsql set search_path = '' as $$
declare
  last_block timestamptz;
  tell_owner boolean;
begin
  perform pg_advisory_xact_lock(hashtext('admin-ip:' || p_ip));
  select blocked_until into last_block from public.admin_lockouts where ip = p_ip;
  if last_block > clock_timestamp() then
    return false;
  end if;
  insert into public.admin_log (event, email, ip, device) values ('sign-in failed', p_email, p_ip, p_device);
  if (select count(*) from public.admin_log
      where ip = p_ip and event = 'sign-in failed'
        and at > greatest(clock_timestamp() - interval '15 minutes', coalesce(last_block, '-infinity'))) < 5 then
    return false;
  end if;
  insert into public.admin_lockouts (ip, blocked_until) values (p_ip, clock_timestamp() + interval '15 minutes')
    on conflict (ip) do update set blocked_until = excluded.blocked_until;
  perform pg_advisory_xact_lock(hashtext('admin-lockout-alert'));
  tell_owner := not exists (select 1 from public.admin_log where alerted and at > clock_timestamp() - interval '1 hour');
  insert into public.admin_log (event, email, ip, device, alerted) values ('locked out', p_email, p_ip, p_device, tell_owner);
  return tell_owner;
end $$;

-- Close everything to everyone but the owner, including the Supabase roles where
-- they exist.
do $$
declare
  item text;
  who text;
begin
  for item in select unnest(array['passkeys', 'sessions', 'setup_links', 'challenges', 'log', 'lockouts']) loop
    execute format('alter table public.admin_%s enable row level security', item);
  end loop;
  for who in select 'public' union all select quote_ident(rolname) from pg_roles where rolname in ('anon', 'authenticated', 'service_role') loop
    execute format('revoke all on public.admin_passkeys, public.admin_sessions, public.admin_setup_links, public.admin_challenges, public.admin_log, public.admin_lockouts from %s', who);
    execute format('revoke all on sequence public.admin_log_id_seq from %s', who);
    execute format('revoke all on function public.admin_acting_email, public.admin_start_session, public.admin_add_passkey, public.admin_create_setup_link, public.admin_remove_passkey, public.admin_record_failure from %s', who);
  end loop;
end $$;

commit;
