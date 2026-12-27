-- Vendor PIN brute-force protection (Postgres-backed, no Redis) + hot-path indexes.
-- Replaces the relaxed 10-failures-per-2-minutes fixed window from
-- 20261002160500_relax_pin_lockout.sql with a sliding window:
--   * max 5 failed attempts per outlet per 15 minutes
--   * max 20 failed attempts per source IP per 15 minutes (higher because
--     campus NAT means many cafes can share one public IP)
--   * exponential backoff between failures for one outlet: 2s, 5s, 15s, 45s,
--     then the 15-minute lockout at the 5th failure
-- A 4-digit PIN has 10,000 combinations; at 5 guesses per 15 minutes per
-- outlet, exhausting the space takes ~21 days of sustained attack instead of
-- roughly a day and a half under the relaxed window.
-- Only a SHA-256 hash of the source IP is stored, never the raw address.
begin;

create table if not exists private.pin_attempts (
  id bigint generated always as identity primary key,
  outlet_id uuid not null,
  ip_hash text,
  succeeded boolean not null,
  attempted_at timestamptz not null default clock_timestamp()
);
alter table private.pin_attempts enable row level security;
revoke all on private.pin_attempts from public, anon, authenticated;
grant select, insert, delete on private.pin_attempts to service_role;

create index if not exists pin_attempts_outlet_time_idx
  on private.pin_attempts (outlet_id, attempted_at desc) where not succeeded;
create index if not exists pin_attempts_ip_time_idx
  on private.pin_attempts (ip_hash, attempted_at desc) where not succeeded and ip_hash is not null;

-- failures counter is kept in sync for compatibility; cap it back at 5.
update private.vendor_pins set failures = least(failures, 5);
alter table private.vendor_pins drop constraint if exists vendor_pins_failures_check;
alter table private.vendor_pins add constraint vendor_pins_failures_check check (failures between 0 and 5);

drop function if exists public.verify_vendor_pin(uuid, text);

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

  -- Serialize attempts per outlet, and per source IP across outlets, so the
  -- counts below cannot be raced by parallel requests.
  perform pg_advisory_xact_lock(hashtext('pin-outlet:' || p_outlet_id::text));
  if p_ip_hash is not null then
    perform pg_advisory_xact_lock(hashtext('pin-ip:' || p_ip_hash));
  end if;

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

-- ---------------------------------------------------------------------------
-- Hot-path composite indexes, matched to queries in src/lib/api.ts.
-- Existing single-column indexes (food_items.vendor_id, reactions.food_item_id,
-- reviews.food_item_id, orders(vendor_id, created_at)) are left in place.
-- ---------------------------------------------------------------------------

-- fetchVendorItems: vendor menu ordered by created_at; fetchVendorStats likes sum.
create index if not exists food_items_vendor_created_idx
  on public.food_items (vendor_id, created_at);
-- fetchFoodItems(category): discovery grid filtered by category, ordered.
create index if not exists food_items_category_created_idx
  on public.food_items (category, created_at);
-- getMyVendor: owner lookup among active vendors.
create index if not exists vendors_owner_active_idx
  on public.vendors (owner_id) where is_active;
-- fetchMyReactions: all reactions for one visitor (unique index leads with
-- food_item_id, so it cannot serve a user_key-only lookup).
create index if not exists reactions_user_item_idx
  on public.reactions (user_key, food_item_id);
-- Menu rating joins + fetchVendorStats avg rating: cover rating per item.
create index if not exists reviews_item_rating_idx
  on public.reviews (food_item_id, rating);
-- fetchVendorStats traffic: portal events per vendor since midnight.
create index if not exists portal_events_vendor_time_idx
  on public.portal_events (vendor_id, created_at desc);
-- Vendor order queue / stats by status within a vendor.
create index if not exists orders_vendor_status_created_idx
  on public.orders (vendor_id, status, created_at desc);

commit;
