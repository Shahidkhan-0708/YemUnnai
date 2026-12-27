// Concurrency benchmark for the vendor PIN rate limiter.
//
// Fires N concurrent wrong-PIN logins at the live vendor-pin-login Edge
// Function using a dummy outlet id (no real cafe, no real PIN) and reports
// status counts plus P50/P95 latency as JSON. With the Postgres limiter
// live (5 failures / 15 min per outlet, exponential backoff), most of the
// burst should come back 429 with retrySeconds; a 200 would mean the
// limiter is not actually in the path.
//
// Usage:
//   SUPABASE_URL=https://<project>.supabase.co \
//   SUPABASE_ANON_KEY=<publishable key, sb_publishable_...> \
//   node scripts/benchmark_pin_concurrency.mjs [--requests 20]
//
// Use the publishable key, not the legacy anon JWT (disabled on this
// project). It is sent only as the apikey header; the function runs
// with verify_jwt = false, PIN verification is its authentication.
// The key is read from the environment only and is never printed.
// Note: each run adds failed attempts for the dummy outlet (and this
// source IP) to private.pin_attempts; rows age out of the 15-minute
// window on their own. Do not point this at a real outlet id.

const DUMMY_OUTLET_ID = '00000000-0000-4000-8000-000000000002';
const WRONG_PIN = '9999';
const REQUEST_TIMEOUT_MS = 15000;

/** Linear-interpolation percentile of a numeric array. p in [0, 100]. */
export function percentile(values, p) {
  if (!Array.isArray(values) || values.length === 0) return null;
  if (p < 0 || p > 100) throw new RangeError(`percentile out of range: ${p}`);
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0];
  const rank = (p / 100) * (sorted.length - 1);
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  if (low === high) return sorted[low];
  return sorted[low] + (sorted[high] - sorted[low]) * (rank - low);
}

const round1 = value => (value === null ? null : Math.round(value * 10) / 10);

/** Parse a Server-Timing header into { parse, rpc, total } durations in ms. */
export function parseServerTiming(header) {
  if (!header) return null;
  const out = {};
  for (const part of header.split(',')) {
    const match = part.trim().match(/^(parse|rpc|total);dur=([0-9.]+)$/);
    if (match) out[match[1]] = Number(match[2]);
  }
  return Object.keys(out).length ? out : null;
}

function timingStats(values) {
  if (!values.length) return null;
  return {
    count: values.length,
    p50: round1(percentile(values, 50)),
    p95: round1(percentile(values, 95)),
    max: round1(Math.max(...values)),
  };
}

/**
 * Summarize benchmark results: [{ status, latencyMs, retrySeconds? }].
 * status is an HTTP status number, or 'network_error' / 'timeout'.
 */
export function summarize(results) {
  const statusCounts = {};
  for (const result of results) {
    const key = String(result.status);
    statusCounts[key] = (statusCounts[key] ?? 0) + 1;
  }
  const latencies = results.map(result => result.latencyMs);
  const retrySeconds = results
    .map(result => result.retrySeconds)
    .filter(value => typeof value === 'number');
  return {
    requests: results.length,
    status_counts: statusCounts,
    latency_ms: {
      min: round1(latencies.length ? Math.min(...latencies) : null),
      p50: round1(percentile(latencies, 50)),
      p95: round1(percentile(latencies, 95)),
      max: round1(latencies.length ? Math.max(...latencies) : null),
      mean: round1(
        latencies.length
          ? latencies.reduce((sum, value) => sum + value, 0) / latencies.length
          : null,
      ),
    },
    retry_seconds_seen: retrySeconds.length
      ? { min: Math.min(...retrySeconds), max: Math.max(...retrySeconds) }
      : null,
    // Server-Timing split from the edge function (null until the
    // instrumentation deploy is live). overhead = client latency minus
    // function total, i.e. network + platform time outside the handler.
    server_timing_ms: {
      parse: timingStats(results.map(r => r.serverTiming?.parse).filter(v => typeof v === 'number')),
      rpc: timingStats(results.map(r => r.serverTiming?.rpc).filter(v => typeof v === 'number')),
      total: timingStats(results.map(r => r.serverTiming?.total).filter(v => typeof v === 'number')),
      overhead: timingStats(results
        .filter(r => typeof r.serverTiming?.total === 'number')
        .map(r => r.latencyMs - r.serverTiming.total)),
    },
  };
}

async function attempt(url, anonKey) {
  const started = performance.now();
  try {
    const response = await fetch(`${url}/functions/v1/vendor-pin-login`, {
      method: 'POST',
      // x-region pins the function to the database region (ap-south-1);
      // without it anycast served ap-southeast-1 and rpc P50 was ~8x higher.
      headers: { apikey: anonKey, 'Content-Type': 'application/json', 'x-region': 'ap-south-1' },
      body: JSON.stringify({ outletId: DUMMY_OUTLET_ID, pin: WRONG_PIN }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    let retrySeconds;
    try {
      const body = await response.json();
      if (typeof body?.retrySeconds === 'number') retrySeconds = body.retrySeconds;
    } catch {
      // Non-JSON body: status and latency still count.
    }
    return {
      status: response.status,
      latencyMs: performance.now() - started,
      retrySeconds,
      serverTiming: parseServerTiming(response.headers.get('server-timing')),
    };
  } catch (error) {
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    return {
      status: timedOut ? 'timeout' : 'network_error',
      latencyMs: performance.now() - started,
    };
  }
}

async function main() {
  const missing = ['SUPABASE_URL', 'SUPABASE_ANON_KEY'].filter(name => !process.env[name]);
  if (missing.length > 0) {
    console.error(`Missing required environment variables: ${missing.join(', ')}`);
    process.exit(1);
  }
  const url = process.env.SUPABASE_URL.replace(/\/+$/, '');
  const anonKey = process.env.SUPABASE_ANON_KEY;

  const flagIndex = process.argv.indexOf('--requests');
  const requests = flagIndex >= 0 ? Number(process.argv[flagIndex + 1]) : 20;
  if (!Number.isInteger(requests) || requests < 1 || requests > 200) {
    console.error('--requests must be an integer between 1 and 200');
    process.exit(1);
  }

  const wallStarted = performance.now();
  const results = await Promise.all(
    Array.from({ length: requests }, () => attempt(url, anonKey)),
  );
  const summary = summarize(results);
  console.log(JSON.stringify({
    benchmark: 'vendor-pin-login concurrency (dummy outlet, wrong PIN)',
    outlet_id: DUMMY_OUTLET_ID,
    wall_ms: round1(performance.now() - wallStarted),
    ...summary,
  }, null, 2));

  // A 200 on a wrong PIN for a dummy outlet means the limiter/auth path
  // is broken; surface that as a failing exit code, not just a number.
  if ((summary.status_counts['200'] ?? 0) > 0) {
    console.error('FAIL: wrong PIN returned 200; PIN verification is not enforcing.');
    process.exit(1);
  }
}

const invokedDirectly =
  process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (invokedDirectly) {
  await main();
}
