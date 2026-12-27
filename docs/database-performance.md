# Database performance

Hot queries live in `src/lib/api.ts`. Composite indexes for them are in
`supabase/migrations/20261007090000_pin_rate_limit_and_indexes.sql` (apply it
in the Supabase SQL editor or with the Supabase CLI; it is not applied
automatically).

| Query | Index |
| --- | --- |
| Vendor menu (`fetchVendorItems`) | `food_items (vendor_id, created_at)` |
| Discovery by category (`fetchFoodItems`) | `food_items (category, created_at)` |
| Owner's cafe (`getMyVendor`) | `vendors (owner_id) where is_active` |
| My reactions (`fetchMyReactions`) | `reactions (user_key, food_item_id)` |
| Rating joins / average rating | `reviews (food_item_id, rating)` |
| Vendor traffic today (`fetchVendorStats`) | `portal_events (vendor_id, created_at desc)` |
| Vendor order queue by status | `orders (vendor_id, status, created_at desc)` |
| PIN attempt windows | `private.pin_attempts (outlet_id, attempted_at desc)`, `(ip_hash, attempted_at desc)` |

## Verify with EXPLAIN ANALYZE

Run these in the Supabase SQL editor after applying the migration, replacing
the example UUIDs with real ids. Look for `Index Scan` / `Index Only Scan`
using the indexes above instead of `Seq Scan` on `food_items`, `orders`, or
`portal_events`. Small tables may still seq-scan legitimately; re-check as
row counts grow. No performance numbers are claimed here because none have
been measured against production data yet.

```sql
explain analyze
select * from public.food_items
where vendor_id = '00000000-0000-4000-8000-000000000000'
order by created_at;

explain analyze
select * from public.food_items
where category = 'cooked'
order by created_at;

explain analyze
select id, name, is_online, image_url from public.vendors
where owner_id = '00000000-0000-4000-8000-000000000000' and is_active = true;

explain analyze
select food_item_id, value from public.reactions
where user_key = 'anon:example';

explain analyze
select count(*) from public.orders
where vendor_id = '00000000-0000-4000-8000-000000000000'
  and created_at >= date_trunc('day', now());

explain analyze
select session_id, created_at from public.portal_events
where vendor_id = '00000000-0000-4000-8000-000000000000'
  and created_at >= date_trunc('day', now());
```

If a plan still seq-scans a large table, check `pg_stat_user_indexes` for
unused indexes before adding more, and run `analyze` on the table after bulk
imports.
