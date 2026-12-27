const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Expose-Headers': 'Server-Timing',
  'Cache-Control': 'no-store',
};

/**
 * SHA-256 of the source IP for per-IP rate limiting. The raw address is
 * never stored or logged; only this hash reaches the database.
 */
export async function hashSourceIp(request) {
  const forwarded = request.headers.get('x-forwarded-for');
  const ip = (forwarded ? forwarded.split(',')[0] : '')
    || request.headers.get('cf-connecting-ip')
    || request.headers.get('x-real-ip')
    || '';
  const trimmed = ip.trim().slice(0, 64);
  if (!trimmed) return null;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(trimmed));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

/** fetch is injectable so the same deployed handler can be checked without live credentials. */
export async function handlePinLogin(request, { url, serviceKey }, fetcher = fetch) {
  // Server-Timing carries durations only (parse / rpc / total, ms) so latency
  // can be split between this function and the database RPC. It never
  // contains the PIN, outlet id, IP, or any credential.
  const t0 = performance.now();
  let parseMs = null;
  let rpcMs = null;
  const serverTiming = () => [
    ...(parseMs === null ? [] : [`parse;dur=${parseMs.toFixed(1)}`]),
    ...(rpcMs === null ? [] : [`rpc;dur=${rpcMs.toFixed(1)}`]),
    `total;dur=${(performance.now() - t0).toFixed(1)}`,
  ].join(', ');
  const reply = (status, body) => {
    // One structured log line per request for Supabase function logs.
    // Durations and status only -- never PIN, outlet id, IP or credentials.
    console.log(JSON.stringify({
      event: 'pin_login', status,
      parseMs: parseMs === null ? null : Math.round(parseMs * 10) / 10,
      rpcMs: rpcMs === null ? null : Math.round(rpcMs * 10) / 10,
      totalMs: Math.round((performance.now() - t0) * 10) / 10,
    }));
    return Response.json(body, {
      status, headers: { ...cors, 'Server-Timing': serverTiming() },
    });
  };
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: { ...cors, 'Server-Timing': serverTiming() } });
  }
  if (request.method !== 'POST') return reply(405, { error: 'Use POST.' });
  if (!url || !serviceKey) return reply(503, { error: 'Business portal is unavailable.' });
  try {
    const text = await request.text();
    if (text.length > 1024) { parseMs = performance.now() - t0; return reply(413, { error: 'Request is too large.' }); }
    let body;
    try { body = JSON.parse(text); } catch { parseMs = performance.now() - t0; return reply(400, { error: 'Invalid request.' }); }
    const { outletId, pin } = body ?? {};
    if (typeof outletId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(outletId)
      || typeof pin !== 'string' || !/^\d{4}$/.test(pin)) { parseMs = performance.now() - t0; return reply(400, { error: 'Select a cafe and enter four digits.' }); }
    parseMs = performance.now() - t0;
    const headers = { apikey: serviceKey, 'Content-Type': 'application/json' };
    // Opaque secret keys authenticate on apikey; only legacy keys are JWTs.
    if (serviceKey.startsWith('eyJ')) headers.Authorization = `Bearer ${serviceKey}`;
    const ipHash = await hashSourceIp(request);
    const rpcStart = performance.now();
    let verified;
    try {
      verified = await fetcher(`${url}/rest/v1/rpc/verify_vendor_pin`, {
        method: 'POST', headers, body: JSON.stringify({ p_outlet_id: outletId, p_pin: pin, p_ip_hash: ipHash }), signal: AbortSignal.timeout(10000),
      });
    } catch (error) {
      rpcMs = performance.now() - rpcStart;
      throw error;
    }
    if (!verified.ok) { rpcMs = performance.now() - rpcStart; return reply(503, { error: 'Business portal is unavailable. Please try again.' }); }
    const result = await verified.json();
    rpcMs = performance.now() - rpcStart;
    if (!result.ok) return reply(result.retrySeconds > 0 ? 429 : 401, {
      error: result.retrySeconds > 45 ? 'Too many attempts. Please wait before trying again.' : 'The cafe or PIN is incorrect.',
      ...(result.retrySeconds > 0 ? { retrySeconds: result.retrySeconds } : {}),
    });
    const generated = await fetcher(`${url}/auth/v1/admin/generate_link`, {
      method: 'POST', headers, body: JSON.stringify({ type: 'magiclink', email: result.email }), signal: AbortSignal.timeout(10000),
    });
    if (!generated.ok) return reply(503, { error: 'Unable to sign in. Please try again.' });
    const link = await generated.json();
    if (link.id !== result.userId || typeof link.hashed_token !== 'string') return reply(503, { error: 'Unable to sign in. Please contact support.' });
    return reply(200, { token_hash: link.hashed_token });
  } catch {
    return reply(503, { error: 'Unable to connect. Please try again.' });
  }
}
