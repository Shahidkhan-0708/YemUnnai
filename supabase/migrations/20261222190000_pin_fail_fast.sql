-- Vendor PIN fail-fast: reject already-blocked outlets before taking locks.
--
-- Measured before this change (22 Dec 2026, live edge function, dummy outlet):
-- a single warm blocked request took ~1.1 s and 20 concurrent wrong-PIN
-- requests had P50 ~2.3 s. The advisory locks are per-outlet and per-IP
-- (hashtext('pin-outlet:...') / hashtext('pin-ip:...')), not global -- but a
-- burst against one outlet still serializes through that outlet's lock even
-- though every request after the first is already known to be blocked.
--
-- This migration adds an unlocked pre-check of the outlet's committed
-- failures: if the outlet is already in backoff or lockout, return the same
-- retrySeconds response immediately. Otherwise take the same per-outlet and
-- per-IP advisory locks as before and run the full locked recheck unchanged,
-- so parallel guesses still cannot race past the counter. All limits,
-- backoff steps, responses, and PIN verification are identical to
-- 20261007090000_pin_rate_limit_and_indexes.sql.
begin;

create or replace function public.verify_vendor_pin(p_outlet_id uuid, p_pin text, p_ip_hash text default null)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  credential private.vendor_pins%rowtype;
  account_email text;
  checked_at timestamptz := clock_timestamp();
  window_start timestamptz := checked_at - interval '15 minutes';
  outlet_failures integer;
  ip_failures integer;
  oldest_failure timestamptz;
  last_failure timestamptz;
  backoff_seconds integer;
  retry_seconds integer;
begin
  if p_pin is null or p_pin !~ '^[0-9]{4}$' then
    return jsonb_build_object('ok', false);
  end if;
  if p_ip_hash is not null and p_ip_hash !~ '^[0-9a-f]{64}$' then
    p_ip_hash := null;
  end if;


  -- Fail-fast pre-check (no lock): if this outlet is already in backoff or
  -- lockout from committed failures, reject immediately instead of queueing
  -- behind the per-outlet advisory lock. This read is advisory only -- it can
  -- miss in-flight attempts that have not inserted yet, so the locked path
  -- below re-reads and re-checks everything before evaluating the PIN.
  -- A concurrent success clearing failures just after this read can cause one
  -- spurious 429; the next try succeeds. That trade-off is deliberate: it
  -- keeps blocked bursts from serializing through the lock.
  select count(*), min(attempted_at), max(attempted_at)
    into outlet_failures, oldest_failure, last_failure
    from private.pin_attempts
   where outlet_id = p_outlet_id and not succeeded and attempted_at > window_start;

  if outlet_failures >= 5 then
    retry_seconds := greatest(1, ceil(extract(epoch from oldest_failure + interval '15 minutes' - checked_at))::integer);
    return jsonb_build_object('ok', false, 'retrySeconds', retry_seconds);
  end if;

  if outlet_failures > 0 and last_failure is not null then
    backoff_seconds := (array[2, 5, 15, 45])[least(outlet_failures, 4)];
    if checked_at < last_failure + make_interval(secs => backoff_seconds) then
      retry_seconds := greatest(1, ceil(extract(epoch from last_failure + make_interval(secs => backoff_seconds) - checked_at))::integer);
      return jsonb_build_object('ok', false, 'retrySeconds', retry_seconds);
    end if;
  end if;

  -- Serialize attempts per outlet, and per source IP across outlets, so the
  -- counts below cannot be raced by parallel requests.
  perform pg_advisory_xact_lock(hashtext('pin-outlet:' || p_outlet_id::text));
  if p_ip_hash is not null then
    perform pg_advisory_xact_lock(hashtext('pin-ip:' || p_ip_hash));
  end if;

  -- Time may have passed waiting on the locks; recheck against a fresh clock.
  checked_at := clock_timestamp();
  window_start := checked_at - interval '15 minutes';

  -- Opportunistic cleanup, bounded to this outlet/IP.
  delete from private.pin_attempts
   where attempted_at < checked_at - interval '1 day'
     and (outlet_id = p_outlet_id or (p_ip_hash is not null and ip_hash = p_ip_hash));

  select count(*), min(attempted_at), max(attempted_at)
    into outlet_failures, oldest_failure, last_failure
    from private.pin_attempts
   where outlet_id = p_outlet_id and not succeeded and attempted_at > window_start;

  if outlet_failures >= 5 then
    retry_seconds := greatest(1, ceil(extract(epoch from oldest_failure + interval '15 minutes' - checked_at))::integer);
    return jsonb_build_object('ok', false, 'retrySeconds', retry_seconds);
  end if;

  if p_ip_hash is not null then
    select count(*), min(attempted_at) into ip_failures, oldest_failure
      from private.pin_attempts
     where ip_hash = p_ip_hash and not succeeded and attempted_at > window_start;
    if ip_failures >= 20 then
      retry_seconds := greatest(1, ceil(extract(epoch from oldest_failure + interval '15 minutes' - checked_at))::integer);
      return jsonb_build_object('ok', false, 'retrySeconds', retry_seconds);
    end if;
  end if;

  -- Exponential backoff after each failure: 2s, 5s, 15s, 45s.
  if outlet_failures > 0 and last_failure is not null then
    backoff_seconds := (array[2, 5, 15, 45])[least(outlet_failures, 4)];
    if checked_at < last_failure + make_interval(secs => backoff_seconds) then
      retry_seconds := greatest(1, ceil(extract(epoch from last_failure + make_interval(secs => backoff_seconds) - checked_at))::integer);
      return jsonb_build_object('ok', false, 'retrySeconds', retry_seconds);
    end if;
  end if;

  select * into credential from private.vendor_pins where outlet_id = p_outlet_id for update;
  if not found then
    insert into private.pin_attempts(outlet_id, ip_hash, succeeded) values (p_outlet_id, p_ip_hash, false);
    return jsonb_build_object('ok', false);
  end if;

  if extensions.crypt(p_pin, credential.pin_hash) <> credential.pin_hash then
    insert into private.pin_attempts(outlet_id, ip_hash, succeeded) values (p_outlet_id, p_ip_hash, false);
    outlet_failures := outlet_failures + 1;
    update private.vendor_pins
       set failures = least(outlet_failures, 5), window_started_at = checked_at
     where outlet_id = p_outlet_id;
    return jsonb_build_object('ok', false, 'retrySeconds',
      case when outlet_failures >= 5 then 900
           else (array[2, 5, 15, 45])[least(outlet_failures, 4)] end);
  end if;

  select u.email into account_email from auth.users u join public.vendors v on v.owner_id = u.id
    where v.id = p_outlet_id and u.id = credential.user_id and v.is_active = true;
  if account_email is null then
    insert into private.pin_attempts(outlet_id, ip_hash, succeeded) values (p_outlet_id, p_ip_hash, false);
    return jsonb_build_object('ok', false);
  end if;

  insert into private.pin_attempts(outlet_id, ip_hash, succeeded) values (p_outlet_id, p_ip_hash, true);
  delete from private.pin_attempts where outlet_id = p_outlet_id and not succeeded;
  update private.vendor_pins set failures = 0, window_started_at = checked_at where outlet_id = p_outlet_id;
  return jsonb_build_object('ok', true, 'email', account_email, 'userId', credential.user_id);
end;
$$;
revoke all on function public.verify_vendor_pin(uuid, text, text) from public, anon, authenticated;
grant execute on function public.verify_vendor_pin(uuid, text, text) to service_role;

commit;
