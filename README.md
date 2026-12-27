# YEMEMUNNAI — Hyperlocal Campus Food Discovery

React 19 + Vite + Tailwind 4 frontend with a **Supabase backend** (Postgres, Auth, Realtime, Storage).

## Backend setup (5 minutes)

1. Create a Supabase project at [supabase.com/dashboard](https://supabase.com/dashboard).
2. Open **SQL Editor → New query**, paste the whole of [`supabase/schema.sql`](supabase/schema.sql), and **Run**.
   This creates tables, RLS policies, counter triggers, realtime publications, the `food-photos` storage bucket,
   and sample shops and menu items. Vendor accounts are provisioned separately.
3. Copy **Project Settings → API → Project URL** and a **publishable** key.
4. `cp .env.example .env.local`, paste the two values, then `npm run dev`.

Without credentials the app shows a **preview menu** with local data; ordering and business login require the backend.
The business portal requires a configured backend and an authenticated cafe account.

## Business portal login

Apply the `vendor_pin_login` migration, provision accounts using `supabase/setup_vendor_auth.mjs`,
and deploy `vendor-pin-login`. See [server setup and verification](supabase/functions/vendor-pin-login/README.md).
The outlet picker and four-digit keypad remain; PINs are checked on the server, with Postgres-backed rate limiting:
five failed attempts per cafe per sliding 15 minutes (plus per-IP limits and
exponential backoff) lock further tries. Private PINs are stored locally in `supabase/vendor-pins.local`,
which is ignored by git and excluded from deployment.

Run `node supabase/test_vendor_pin.mjs` for the handler checks. Administrative scripts require
server environment variables; never put an administrative key or a PIN in a `VITE_` variable.

### PIN rate-limit concurrency benchmark (22 Dec 2026)

20 concurrent wrong-PIN requests were fired at the live `vendor-pin-login` edge
function against a dummy outlet id (no real vendor involved):

| Metric | Result |
| --- | --- |
| Responses | 1× `401` invalid PIN, 19× `429` rate limited (`retrySeconds: 5`) |
| Latency P50 | 2758.5 ms |
| Latency P95 | 3058 ms |
| Latency max | 3103.2 ms |
| Wall time (all 20) | 3115 ms |

The limiter held under concurrency: only the first attempt was evaluated as a
PIN check and the remaining 19 were rejected by the backoff, with no race
bypass. Latency is honestly high. Warm follow-up measurements the same day:
a single already-blocked request took ~1.1 s, and 20 concurrent wrong-PIN
requests had P50 ~2.3 s. The advisory locks are per-outlet and per-IP, not
global, so other cafes are not blocked by one outlet's burst — but requests
against the same outlet serialize through its lock even when every one of
them is already known to be in backoff.

The fail-fast migration
(`supabase/migrations/20261222190000_pin_fail_fast.sql`) is live: an unlocked
pre-check returns the same `retrySeconds` response immediately when the outlet
is already in backoff or lockout, while requests that pass it still take the
per-outlet/per-IP locks and run the full locked recheck. It barely moved
latency (warm concurrent P50 ~2.30 s -> ~2.06 s), so on 23 Dec 2026 the edge
function was redeployed with `Server-Timing` instrumentation
(parse / rpc / total durations; no PIN, outlet, IP, or credential in the
header) and the same dummy-outlet benchmark was re-run twice:

| Split (20 concurrent, P50) | Run 1 | Run 2 (warm) |
| --- | --- | --- |
| Responses | 1x `401`, 19x `429` | 1x `401`, 19x `429` |
| Client latency | 2232.7 ms | 2485.4 ms |
| Function total | 810.7 ms | 1023.9 ms |
| Database RPC | 810.5 ms | 1023.7 ms |
| Parse/validation | 0.1 ms | 0.1 ms |
| Overhead (client - function) | 1436.7 ms | 1425.0 ms |

A single warm blocked request took 1404.7 ms client-side, of which 834.9 ms
was the RPC. So the handler code itself is not the bottleneck: roughly
0.8-1.0 s sits in the edge-function-to-PostgREST-to-database RPC path even
for an already-blocked request, and roughly 1.4 s sits outside the function
(client network + platform; the benchmark client opens a fresh TLS
connection per request, so a browser with keep-alive may see less). Zero
race bypass in both runs. The below-600 ms target is not met yet; the next
step is finding why the RPC path costs ~0.8 s for an indexed count query
(region/compute/pooling), not more handler code.

Afternoon follow-up (23 Dec 2026): the split is measured. In the SQL editor
the blocked-path select executes in 0.149 ms (Index Only Scan), the full
`verify_vendor_pin` in 59.717 ms, and `pg_stat_statements` shows its
highest-call statement at 186 calls / 81.98 ms mean / 612.22 ms max. The
database region is ap-south-1 (Mumbai) while the edge function served from
ap-southeast-1 (Singapore, `x-sb-edge-region` header), so every RPC crosses
regions. A fresh 20-concurrent run the same afternoon: 1x `401`, 19x `429`,
client P50 2976.0 ms, RPC P50 1277.0 ms, parse P50 0.1 ms — zero bypass,
target still not met. Next test: pin the function region to ap-south-1 and
re-run the identical benchmark.

Region pin tested live the same afternoon (`x-region: ap-south-1` request
header; response `x-sb-edge-region: ap-south-1` confirms the override): warm
single request RPC 82.8 ms; 20 concurrent (dummy outlet already locked out,
all `429`) RPC P50 146.2 ms / P95 538.0 ms, down from 1277.0 / 1646.9 ms
unpinned. Client P50 from the benchmark machine was 2209.0 ms because that
machine is far from Mumbai and opens a fresh TLS connection per request, so
the RPC segment is the clean before/after metric here. The frontend PIN
invoke now sends the `x-region` header; it reaches users on the next deploy.

Correction, same afternoon: on the identical test after the dummy lockout
expired (1x `401`, 19x `429`), pinned RPC P50 was 1197.9 ms — barely below
the unpinned 1277.0 ms. The 146.2 ms run was already locked out, so it took
the unlocked fail-fast pre-check. A burst that arrives before the first
failure commits passes that pre-check and serialises on the per-outlet
advisory lock; at ~60 ms per locked transaction the queue is ~1.2 s. Region
pinning fixes the single/blocked path, not the burst queue. Next candidate:
try-lock with immediate `429` instead of queueing, pending review.

Try-lock is live (`20261223150000_pin_try_lock.sql`). Identical clean burst,
warm: 1x `401`, 19x `429`, RPC P50 105.3 ms / P95 199.8 ms, down from
1197.9 / 1357.9 ms pinned-but-queueing and 1277.0 / 1646.9 ms unpinned.
Zero bypass. Caveat: the first clean burst on cold isolates still measured
RPC P50 1315.5 ms with parse inflated to 51.5 ms P50, so cold-start cost
under concurrency remains; the warm path is fixed, the cold path is not
claimed fixed. A repeat warm clean burst measured RPC P50 566.2 ms / P95
887.8 ms (same 1x `401`, 19x `429` try-lock rejections), so the honest
summary is variance, not a clean pass: three clean try-lock bursts gave RPC
P50 1315.5, 105.3, and 566.2 ms. Lock queueing is gone; the remaining
instability is in the edge-to-PostgREST hop under concurrent isolates.

## Architecture

The earlier consumer interface is restored. The [consumer system blueprint](docs/consumer-design-system.md)
is archived; business PIN security and order tracking fixes remain active.

```
supabase/schema.sql      Tables (vendors, food_items, reactions, reviews, orders),
                         RLS policies, counter triggers, storage bucket, seed data
src/lib/supabase.ts      Client singleton (null → demo mode)
src/lib/types.ts         DB row shapes + camelCase UI types
src/lib/api.ts           All backend calls (typed data-access layer)
src/lib/hooks.ts         useFoodItems, useShops, useReactions, useVendorSession,
                         useVendorOrders (realtime), useVendorStats
src/components/*         Screens, all wired through the hooks above
```

Key behaviors:

- **Consumer** — no account: likes/dislikes/reviews/orders are keyed by an anonymous `anon:<uuid>` in localStorage; orders INSERT-only via RLS.
- **Vendor** — signs in (Supabase Auth); RLS scopes orders/items strictly to their own shop; order feed updates in realtime; photo uploads go to Storage under `<user-id>/`.
- **Counters** (`likes_count` etc.) are maintained by `SECURITY DEFINER` triggers, so the grid never needs joins.

Currently, two official plugins are available:

- [@vitejs/plugin-react](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react) uses [Oxc](https://oxc.rs)
- [@vitejs/plugin-react-swc](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react-swc) uses [SWC](https://swc.rs/)

## React Compiler

The React Compiler is not enabled on this template because of its impact on dev & build performances. To add it, see [this documentation](https://react.dev/learn/react-compiler/installation).

## Expanding the Oxlint configuration

If you are developing a production application, we recommend enabling type-aware lint rules by installing `oxlint-tsgolint` and editing `.oxlintrc.json`:

```json
{
  "$schema": "./node_modules/oxlint/configuration_schema.json",
  "plugins": ["react", "typescript", "oxc"],
  "options": {
    "typeAware": true
  },
  "rules": {
    "react/rules-of-hooks": "error",
    "react/only-export-components": ["warn", { "allowConstantExport": true }]
  }
}
```

See the [Oxlint rules documentation](https://oxc.rs/docs/guide/usage/linter/rules) for the full list of rules and categories.
