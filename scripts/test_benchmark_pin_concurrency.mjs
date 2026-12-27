// Unit tests for the percentile/summary logic in benchmark_pin_concurrency.mjs.
// No network, no environment variables needed:
//   node scripts/test_benchmark_pin_concurrency.mjs
import assert from 'node:assert/strict';
import { parseServerTiming, percentile, summarize } from './benchmark_pin_concurrency.mjs';

// Percentile: empty, single, endpoints, interpolation, unsorted input.
assert.equal(percentile([], 50), null);
assert.equal(percentile([42], 95), 42);
assert.equal(percentile([10, 20, 30, 40], 0), 10);
assert.equal(percentile([10, 20, 30, 40], 100), 40);
assert.equal(percentile([10, 20, 30, 40], 50), 25);
assert.equal(percentile([40, 10, 30, 20], 50), 25);
assert.ok(Math.abs(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95) - 9.55) < 1e-9);
assert.throws(() => percentile([1], 101), RangeError);

// Summarize: status counts, latency stats, retrySeconds range.
const summary = summarize([
  { status: 401, latencyMs: 100 },
  { status: 429, latencyMs: 200, retrySeconds: 2 },
  { status: 429, latencyMs: 300, retrySeconds: 900 },
  { status: 'network_error', latencyMs: 400 },
]);
assert.equal(summary.requests, 4);
assert.deepEqual(summary.status_counts, { 401: 1, 429: 2, network_error: 1 });
assert.equal(summary.latency_ms.min, 100);
assert.equal(summary.latency_ms.p50, 250);
assert.equal(summary.latency_ms.max, 400);
assert.equal(summary.latency_ms.mean, 250);
assert.deepEqual(summary.retry_seconds_seen, { min: 2, max: 900 });

// Summarize: empty input stays null-safe.
const empty = summarize([]);
assert.equal(empty.requests, 0);
assert.deepEqual(empty.status_counts, {});
assert.equal(empty.latency_ms.p50, null);
assert.equal(empty.retry_seconds_seen, null);

// Server-Timing parsing and split summary.
assert.deepEqual(parseServerTiming('parse;dur=1.2, rpc;dur=340.5, total;dur=345.0'),
  { parse: 1.2, rpc: 340.5, total: 345 });
assert.equal(parseServerTiming(null), null);
assert.equal(parseServerTiming('garbage'), null);
const timed = summarize([
  { status: 429, latencyMs: 1100, serverTiming: { parse: 1, rpc: 900, total: 950 } },
  { status: 429, latencyMs: 1300, serverTiming: { parse: 2, rpc: 1100, total: 1150 } },
]);
assert.equal(timed.server_timing_ms.rpc.p50, 1000);
assert.equal(timed.server_timing_ms.total.max, 1150);
assert.equal(timed.server_timing_ms.overhead.p50, 150);
assert.equal(empty.server_timing_ms.rpc, null);

console.log('PASS: percentile interpolation, status counts, latency summary, Server-Timing split, empty input.');
