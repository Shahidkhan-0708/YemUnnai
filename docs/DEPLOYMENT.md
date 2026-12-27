# Deployment, rollback and backup

## Pieces in production

| Piece | Where | Deploy how |
|---|---|---|
| Frontend (PWA) | Vercel (yemunnai.me) | Push to the production branch; Vercel builds `npm run build` |
| Database + auth | Supabase project `hdwpaxgbdrmezwkwumwk` | SQL migrations in `supabase/migrations/`, applied in order via SQL Editor or Supabase CLI |
| Vendor PIN login | Supabase Edge Function `vendor-pin-login` | Dashboard editor or `supabase functions deploy vendor-pin-login` |

## Environment variables — read this first

- Frontend needs `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY`.
- **`VITE_SUPABASE_ANON_KEY` must hold the publishable key (`sb_publishable_...`), not the legacy anon JWT.** Legacy API keys are disabled on this project (verified 22 Dec 2026: the server answers "Legacy API keys are disabled"). An app built with the legacy key cannot talk to Supabase at all.
- Vite inlines `VITE_` values at build time. Changing the value in Vercel does nothing until you redeploy.
- Server-only secrets (`SUPABASE_SERVICE_ROLE_KEY` / secret key) live in Supabase Edge Function secrets, never in the frontend env, never with a `VITE_` prefix, never committed.

## Deploy checklist

1. `npm run build` and `node supabase/test_vendor_pin.mjs` pass locally.
2. Apply any new migration first if it is additive (new table/function/index). Migrations here are written idempotent (`if not exists`, `create or replace`) so re-running is safe.
3. Deploy the Edge Function if `handler.mjs` changed. Note: the dashboard editor's auto-closing brackets can corrupt pasted multi-line code; deploy via CLI when possible, otherwise paste compact code and verify the deployed file.
4. Push frontend; wait for Vercel build green.
5. Smoke check: open yemunnai.me, menu loads; run `node scripts/health_check.mjs` (needs `SUPABASE_URL` + `SUPABASE_ANON_KEY` publishable key in env).

## Rollback

- **Frontend:** Vercel dashboard → Deployments → previous good deployment → "Promote to Production". Instant, no rebuild. The service worker (`public/sw.js`, cache `yemunnai-v33`) uses network-first for pages, so users pick up the rollback on next load; bump the cache name when shipping a breaking shell change.
- **Edge Function:** redeploy the previous `handler.mjs` from git history (`git show <commit>:supabase/functions/vendor-pin-login/handler.mjs`). The function is stateless; all state is in Postgres.
- **Database:** migrations are additive by design, so rolling back code does not require rolling back schema. `verify_vendor_pin` can be restored by re-running the previous migration file (it is `create or replace`). Never drop `private.pin_attempts` in a hurry — deleting it resets brute-force counters.

## Backup

- Supabase free tier: no automatic point-in-time recovery. Take a manual logical backup before risky changes: Dashboard → Database → Backups (if available on plan), or `pg_dump` with the connection string from Project Settings → Database. Store the dump outside this repo.
- What matters most: `public.vendors`, `public.food_items`, `public.orders`, `private.vendor_pins`, auth users. Menu images live in the repo under `public/` — git history is their backup, which is also why the repo is large; see `docs/repo-cleanup.md` before shrinking it.
- Before any repo history rewrite: create a backup branch and keep a full clone elsewhere. History rewrite is destructive and needs explicit owner approval.

## Observability (current state, honest)

- Edge Function responses carry `Server-Timing: parse;dur=…, rpc;dur=…, total;dur=…` so latency can be split without a dashboard.
- The handler emits one structured JSON log line per request (`event: "pin_login"`, status, durations — never PIN, outlet id, IP or credentials), visible in Supabase → Edge Functions → Logs.
- No Grafana/OpenTelemetry yet: at current scale the Server-Timing split plus Supabase logs answer the real questions. Revisit when traffic or team size grows.
- Known latency issue (measured 22 Dec 2026): client P50 ~2.2–2.5 s under 20-concurrent wrong-PIN load; RPC portion 0.8–1.0 s while a direct database path answers in ~0.35–0.43 s. The edge-to-PostgREST hop is the bottleneck, not SQL. Target client P50 < 600 ms is not met yet.
