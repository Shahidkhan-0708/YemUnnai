// Static checks for the try-lock PIN migration: pre-check first, then
// try-locks in outlet-then-IP order with immediate retrySeconds rejection,
// then the full locked recheck before any PIN evaluation.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const sql = readFileSync(
  new URL('../supabase/migrations/20261223150000_pin_try_lock.sql', import.meta.url),
  'utf8',
);

const precheck = sql.indexOf('Fail-fast pre-check');
const outletLock = sql.indexOf("pg_try_advisory_xact_lock(hashtext('pin-outlet:'");
const ipLock = sql.indexOf("pg_try_advisory_xact_lock(hashtext('pin-ip:'");
const cleanup = sql.indexOf('delete from private.pin_attempts');
const lockedCount = sql.indexOf('into outlet_failures, oldest_failure, last_failure', cleanup);
const pinCheck = sql.indexOf('extensions.crypt(p_pin, credential.pin_hash)');

assert.ok(precheck > -1 && precheck < outletLock, 'pre-check before try-locks');
assert.ok(outletLock > -1 && outletLock < ipLock, 'outlet try-lock before IP try-lock');
assert.ok(ipLock < lockedCount, 'locked recheck after try-locks');
assert.ok(lockedCount < pinCheck, 'PIN evaluated only after locked recheck');
assert.doesNotMatch(sql, /perform pg_advisory_xact_lock/, 'no queueing advisory lock remains');

// Busy-lock rejection: immediate retrySeconds, no failure row inserted.
const lockBlock = sql.slice(outletLock, cleanup);
assert.match(lockBlock, /'retrySeconds', 2/);
assert.doesNotMatch(lockBlock, /insert into private\.pin_attempts/);
assert.doesNotMatch(lockBlock, /crypt\(/);

// Limits and grants unchanged.
assert.match(sql, /outlet_failures >= 5/);
assert.match(sql, /ip_failures >= 20/);
assert.match(sql, /array\[2, 5, 15, 45\]/);
assert.match(sql, /grant execute on function public\.verify_vendor_pin\(uuid, text, text\) to service_role/);

console.log('PASS: try-lock ordering, immediate rejection, unchanged limits.');
