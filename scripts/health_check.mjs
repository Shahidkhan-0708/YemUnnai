#!/usr/bin/env node
// Health check for the live YemUnnai stack. Read-only, dummy data only.
// Usage: SUPABASE_URL=... SUPABASE_ANON_KEY=sb_publishable_... node scripts/health_check.mjs
// Exit 0 = healthy, 1 = something is down. Never prints the key.
const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_ANON_KEY;
if (!url || !key) {
  console.error('Missing SUPABASE_URL and/or SUPABASE_ANON_KEY (publishable sb_publishable_ key).');
  process.exit(1);
}
if (!key.startsWith('sb_publishable_')) {
  console.error('SUPABASE_ANON_KEY is not a publishable key. Legacy anon keys are disabled on this project.');
  process.exit(1);
}

async function timed(name, fn) {
  const start = performance.now();
  try {
    const result = await fn();
    const ms = Math.round(performance.now() - start);
    console.log(JSON.stringify({ check: name, ok: result.ok, status: result.status, ms, ...(result.detail || {}) }));
    return result.ok;
  } catch (error) {
    const ms = Math.round(performance.now() - start);
    console.log(JSON.stringify({ check: name, ok: false, ms, error: String(error?.name || error) }));
    return false;
  }
}

const headers = { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };

// 1. Edge function alive: wrong PIN on a dummy outlet must answer 401/429
//    (never 5xx, never 200). Server-Timing header should be present.
const edgeOk = await timed('vendor-pin-login', async () => {
  const res = await fetch(`${url}/functions/v1/vendor-pin-login`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ outletId: '00000000-0000-4000-8000-000000000003', pin: '9999' }),
    signal: AbortSignal.timeout(15000),
  });
  await res.text();
  return {
    ok: res.status === 401 || res.status === 429,
    status: res.status,
    detail: { serverTiming: res.headers.get('server-timing') || null },
  };
});

// 2. PostgREST reachable with the publishable key (RLS may return 200/401;
//    a network/5xx failure is what we are checking for).
const restOk = await timed('postgrest', async () => {
  const res = await fetch(`${url}/rest/v1/`, { headers, signal: AbortSignal.timeout(15000) });
  await res.text();
  return { ok: res.status < 500, status: res.status };
});

process.exit(edgeOk && restOk ? 0 : 1);
