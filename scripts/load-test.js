'use strict';

/**
 * Zero-dependency concurrent load test for CloudPass.
 * Usage:
 *   node scripts/load-test.js --url http://localhost:3000 --requests 200 --concurrency 20
 *   node scripts/load-test.js --url http://localhost:8080 --requests 400 --concurrency 30
 */

const http = require('node:http');
const https = require('node:https');
const { URL } = require('node:url');

function parseArgs(argv) {
  const args = {
    url: 'http://localhost:3000',
    requests: 200,
    concurrency: 20,
    path: '/api/routes',
  };
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === '--url' && argv[i + 1]) args.url = argv[++i];
    else if (argv[i] === '--requests' && argv[i + 1]) args.requests = Number(argv[++i]);
    else if (argv[i] === '--concurrency' && argv[i + 1]) args.concurrency = Number(argv[++i]);
    else if (argv[i] === '--path' && argv[i + 1]) args.path = argv[++i];
  }
  return args;
}

function sendOne(targetUrl) {
  return new Promise((resolve) => {
    const start = process.hrtime.bigint();
    const lib = targetUrl.protocol === 'https:' ? https : http;
    const req = lib.get(targetUrl, (res) => {
      res.resume();
      res.on('end', () => {
        const ms = Number(process.hrtime.bigint() - start) / 1e6;
        resolve({
          ok: res.statusCode >= 200 && res.statusCode < 400,
          status: res.statusCode,
          ms,
          instanceId: res.headers['x-instance-id'] || 'unknown',
        });
      });
    });
    req.on('error', (err) => {
      const ms = Number(process.hrtime.bigint() - start) / 1e6;
      resolve({ ok: false, status: 0, ms, error: err.message, instanceId: 'error' });
    });
    req.setTimeout(10_000, () => {
      req.destroy(new Error('timeout'));
    });
  });
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

async function main() {
  const args = parseArgs(process.argv);
  const targetUrl = new URL(args.path, args.url);
  console.log(
    `Load testing ${targetUrl.href} — ${args.requests} requests @ concurrency ${args.concurrency}`
  );

  const startedAt = Date.now();
  let issued = 0;
  const results = [];

  async function worker() {
    while (true) {
      if (issued >= args.requests) return;
      issued += 1;
      results.push(await sendOne(targetUrl));
    }
  }

  await Promise.all(Array.from({ length: args.concurrency }, () => worker()));
  const elapsedSec = Math.max(0.001, (Date.now() - startedAt) / 1000);

  const latencies = results.map((r) => r.ms).sort((a, b) => a - b);
  const okCount = results.filter((r) => r.ok).length;
  const errCount = results.length - okCount;
  const statusMap = new Map();
  const instanceMap = new Map();

  for (const r of results) {
    statusMap.set(r.status, (statusMap.get(r.status) || 0) + 1);
    instanceMap.set(r.instanceId, (instanceMap.get(r.instanceId) || 0) + 1);
  }

  console.log('\n=== CloudPass Load Test Summary ===');
  console.log(`Total Requests : ${results.length}`);
  console.log(`Succeeded      : ${okCount}`);
  console.log(`Failed / 429   : ${errCount}`);
  console.log(`Throughput     : ${(results.length / elapsedSec).toFixed(1)} req/s`);
  console.log(`Elapsed        : ${elapsedSec.toFixed(2)} s`);
  console.log(`Latency p50    : ${percentile(latencies, 50).toFixed(2)} ms`);
  console.log(`Latency p95    : ${percentile(latencies, 95).toFixed(2)} ms`);
  console.log(`Latency p99    : ${percentile(latencies, 99).toFixed(2)} ms`);
  console.log(`Status Codes   : ${JSON.stringify(Object.fromEntries(statusMap))}`);
  console.log(`Node Spread    : ${JSON.stringify(Object.fromEntries(instanceMap))}`);
}

main().catch((err) => {
  console.error('Load test failed:', err);
  process.exit(1);
});
