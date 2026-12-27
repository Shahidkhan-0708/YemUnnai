-- Vendor PIN try-lock: reject concurrent attempts instead of queueing.
--
-- Measured 23 Dec 2026 (live, dummy outlet, x-region pinned to ap-south-1,
-- database ap-south-1): already-locked-out 20 concurrent had RPC P50 146.2 ms
-- (unlocked fail-fast pre-check), but the identical burst after lockout
-- expiry had RPC P50 1197.9 ms. Every request passed the pre-check before
-- the first failure committed, then serialised on the per-outlet advisory
-- lock; the queue, not SQL execution (0.149 ms blocked select, 59.7 ms full
-- function in the SQL editor), is the latency.
--
-- This migration keeps the fail-fast pre-check and the full locked recheck
-- identical, but takes both advisory locks with pg_try_advisory_xact_lock.
-- If either lock is busy, the attempt returns the same retrySeconds shape
-- immediately (2 s) without being counted as a failure: only one PIN is
-- evaluated at a time per outlet/IP, so parallel guesses still cannot race
-- the counter, and 99 of 100 parallel guesses bounce without burning crypt
-- CPU. Trade-off: a legitimate double-tap can receive a short 429 and retry,
-- and an attacker can hold the lock briefly to cause vendor-facing 429s
-- without incrementing the counter. Lock order is always outlet, then IP.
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
  -- counts below cannot be raced by parallel requests. Try-lock instead of
  -- queueing: a burst that passed the pre-check before the first failure
  -- committed would otherwise line up on this lock for ~1.2 s. A busy lock
  -- means another attempt is being evaluated right now; reject with a short
  -- retry instead of waiting. Not counted as a failure.
  if not pg_try_advisory_xact_lock(hashtext('pin-outlet:' || p_outlet_id::text)) then
    return jsonb_build_object('ok', false, 'retrySeconds', 2);
  end if;
  if p_ip_hash is not null
     and not pg_try_advisory_xact_lock(hashtext('pin-ip:' || p_ip_hash)) then
    return jsonb_build_object('ok', false, 'retrySeconds', 2);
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
