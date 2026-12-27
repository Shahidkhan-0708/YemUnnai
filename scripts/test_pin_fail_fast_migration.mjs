// Static checks for the fail-fast PIN migration: the unlocked pre-check must
// run before the advisory locks, and the full locked recheck must still run
// after them so parallel guesses cannot race past the counter.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const sql = readFileSync(
  new URL('../supabase/migrations/20261222190000_pin_fail_fast.sql', import.meta.url),
  'utf8',
);

const precheck = sql.indexOf('Fail-fast pre-check');
const outletLock = sql.indexOf("pg_advisory_xact_lock(hashtext('pin-outlet:'");
const ipLock = sql.indexOf("pg_advisory_xact_lock(hashtext('pin-ip:'");
const cleanup = sql.indexOf('delete from private.pin_attempts');
const lockedCount = sql.indexOf('into outlet_failures, oldest_failure, last_failure', cleanup);
const pinCheck = sql.indexOf('extensions.crypt(p_pin, credential.pin_hash)');

assert.ok(precheck > -1, 'pre-check present');
assert.ok(precheck < outletLock, 'pre-check runs before the outlet lock');
assert.ok(outletLock < ipLock, 'outlet lock taken before IP lock');
assert.ok(ipLock < lockedCount, 'locked recheck counts failures after locks');
assert.ok(lockedCount < pinCheck, 'PIN evaluated only after locked recheck');

// Pre-check rejects only on already-committed block state: lockout and backoff.
const precheckBlock = sql.slice(precheck, outletLock);
assert.match(precheckBlock, /outlet_failures >= 5/);
assert.match(precheckBlock, /array\[2, 5, 15, 45\]/);
assert.doesNotMatch(precheckBlock, /insert into private\.pin_attempts/);
assert.doesNotMatch(precheckBlock, /crypt\(/);

// Limits and responses unchanged from the rate-limit migration.
assert.match(sql, /ip_failures >= 20/);
assert.match(sql, /interval '15 minutes'/);
assert.match(sql, /grant execute on function public\.verify_vendor_pin\(uuid, text, text\) to service_role/);

console.log('PASS: fail-fast pre-check ordering, locked recheck, unchanged limits.');
