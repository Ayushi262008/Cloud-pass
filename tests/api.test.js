'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/server');
const { generateQrMatrix, generateQrSvg, rsComputeEcc } = require('../src/qr');

async function startTestServer(overrides = {}) {
  const app = createApp({
    dbPath: ':memory:',
    instanceId: 'test-node-1',
    rateLimitMaxRequests: 1000,
    rateLimitAuthMax: 200,
    passbackCooldownSeconds: 600,
    appSecret: 'test-shared-secret-key-0123456789abcdef',
    ...overrides,
  });

  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  async function req(path, options = {}) {
    const res = await fetch(`${baseUrl}${path}`, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers || {}),
      },
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, headers: res.headers, text, json };
  }

  return { app, baseUrl, req, close: () => app.close() };
}

async function login(req, email, password) {
  const res = await req('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email, password }),
  });
  assert.equal(res.status, 200);
  return res.json;
}

test('health, readiness, metrics, and security headers work', async (t) => {
  const ctx = await startTestServer();
  t.after(() => ctx.close());

  const health = await ctx.req('/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.status, 'ok');
  assert.equal(health.headers.get('x-instance-id'), 'test-node-1');
  assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(health.headers.get('x-frame-options'), 'DENY');

  const ready = await ctx.req('/api/ready');
  assert.equal(ready.status, 200);
  assert.equal(ready.json.db, 'ok');

  const metrics = await ctx.req('/api/metrics');
  assert.equal(metrics.status, 200);
  assert.match(metrics.text, /cloudpass_http_requests_total/);
  assert.match(metrics.text, /cloudpass_uptime_seconds/);
});

test('auth enforces registration validation, password checks, and token integrity', async (t) => {
  const ctx = await startTestServer();
  t.after(() => ctx.close());

  const signup = await ctx.req('/api/auth/register', {
    method: 'POST',
    body: JSON.stringify({
      fullName: 'Priya Sharma',
      email: 'priya@example.com',
      password: 'StrongPassword99',
      discountProfile: 'STANDARD',
      role: 'ADMIN', // Attempt privilege escalation — must be ignored!
    }),
  });
  assert.equal(signup.status, 201);
  assert.equal(signup.json.user.role, 'USER');

  const dup = await ctx.req('/api/auth/register', {
    method: 'POST',
    body: JSON.stringify({
      fullName: 'Priya Dup',
      email: 'priya@example.com',
      password: 'StrongPassword99',
    }),
  });
  assert.equal(dup.status, 409);

  const badPass = await ctx.req('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: 'priya@example.com', password: 'WrongPassword' }),
  });
  assert.equal(badPass.status, 401);

  const tamperedToken = signup.json.token.slice(0, -4) + 'AAAA';
  const me = await ctx.req('/api/auth/me', {
    headers: { Authorization: `Bearer ${tamperedToken}` },
  });
  assert.equal(me.status, 401);
});

test('server prevents incorrect pricing and logs client tampering attempts', async (t) => {
  const ctx = await startTestServer();
  t.after(() => ctx.close());

  const user = await login(ctx.req, 'alice@cloudpass.io', 'Pass1234!');
  const admin = await login(ctx.req, 'conductor@cloudpass.io', 'Admin1234!');
  const routesRes = await ctx.req('/api/routes');
  const airport = routesRes.json.routes.find((r) => r.code === 'R101');
  assert.ok(airport);

  // Genuine server-side quote (Alice is STUDENT: 25% off, plus CLOUD10: 10% off remainder, plus 5% GST)
  const expectedSubtotal = airport.base_fare_cents; // 18000 paise (₹180)
  const afterStudent = expectedSubtotal - Math.round(expectedSubtotal * 0.25); // 13500
  const afterPromo = afterStudent - Math.round(afterStudent * 0.1); // 12150
  const expectedTotal = afterPromo + Math.round(afterPromo * 0.05); // 12758

  const quote = await ctx.req('/api/pricing/quote', {
    method: 'POST',
    headers: { Authorization: `Bearer ${user.token}` },
    body: JSON.stringify({
      routeId: airport.id,
      passType: 'SINGLE',
      promoCode: 'CLOUD10',
      price: 0.01,
      totalCents: 1,
      discountRate: 0.99,
    }),
  });
  assert.equal(quote.status, 200);
  assert.equal(quote.json.tamperDetected, true);
  assert.equal(quote.json.quote.totalCents, expectedTotal);

  // Booking with tampered price still charges exact server fare
  const booked = await ctx.req('/api/passes/book', {
    method: 'POST',
    headers: { Authorization: `Bearer ${user.token}` },
    body: JSON.stringify({
      routeId: airport.id,
      passType: 'SINGLE',
      promoCode: 'CLOUD10',
      passengerName: 'Alice Rivera',
      idLast4: '4821',
      paymentMethod: 'CARD',
      totalCents: 1,
      amount: 0.01,
    }),
  });
  assert.equal(booked.status, 201);
  assert.equal(booked.json.tamperDetected, true);
  assert.equal(booked.json.pass.totalCents, expectedTotal);

  // Audit log captures tampering attempts
  const audit = await ctx.req('/api/audit', {
    headers: { Authorization: `Bearer ${admin.token}` },
  });
  assert.equal(audit.status, 200);
  const tamperLogs = audit.json.logs.filter((l) => l.eventType === 'PRICE_TAMPER_ATTEMPT');
  assert.ok(tamperLogs.length >= 2);
});

test('idempotent booking prevents duplicate charges on retry', async (t) => {
  const ctx = await startTestServer();
  t.after(() => ctx.close());

  const user = await login(ctx.req, 'alice@cloudpass.io', 'Pass1234!');
  const routesRes = await ctx.req('/api/routes');
  const route = routesRes.json.routes[0];
  const idemKey = 'idem-test-unique-key-123';

  const first = await ctx.req('/api/passes/book', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${user.token}`,
      'Idempotency-Key': idemKey,
    },
    body: JSON.stringify({
      routeId: route.id,
      passType: 'DAILY',
      passengerName: 'Alice Rivera',
      idLast4: '4821',
      paymentMethod: 'UPI',
    }),
  });
  assert.equal(first.status, 201);
  assert.equal(first.json.idempotentReplay, false);

  const retry = await ctx.req('/api/passes/book', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${user.token}`,
      'Idempotency-Key': idemKey,
    },
    body: JSON.stringify({
      routeId: route.id,
      passType: 'DAILY',
      passengerName: 'Alice Rivera',
      idLast4: '4821',
      paymentMethod: 'UPI',
    }),
  });
  assert.equal(retry.status, 200);
  assert.equal(retry.json.idempotentReplay, true);
  assert.equal(retry.json.pass.passCode, first.json.pass.passCode);
});

test('ticket loss recovery & QR rotation invalidate stolen screenshots', async (t) => {
  const ctx = await startTestServer();
  t.after(() => ctx.close());

  const user = await login(ctx.req, 'alice@cloudpass.io', 'Pass1234!');
  const admin = await login(ctx.req, 'conductor@cloudpass.io', 'Admin1234!');
  const routesRes = await ctx.req('/api/routes');
  const route = routesRes.json.routes[0];

  const booked = await ctx.req('/api/passes/book', {
    method: 'POST',
    headers: { Authorization: `Bearer ${user.token}` },
    body: JSON.stringify({
      routeId: route.id,
      passType: 'WEEKLY',
      passengerName: 'Alice Rivera',
      idLast4: '4821',
      paymentMethod: 'CARD',
    }),
  });
  const oldQr = booked.json.pass.qrToken;
  const passCode = booked.json.pass.passCode;

  // Recover pass list from a fresh login (simulating new phone)
  const freshLogin = await login(ctx.req, 'alice@cloudpass.io', 'Pass1234!');
  const wallet = await ctx.req('/api/passes', {
    headers: { Authorization: `Bearer ${freshLogin.token}` },
  });
  assert.equal(wallet.status, 200);
  assert.ok(wallet.json.passes.some((p) => p.passCode === passCode));

  // Rotate QR after losing old phone
  const rotated = await ctx.req(`/api/passes/${passCode}/rotate`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${freshLogin.token}` },
  });
  assert.equal(rotated.status, 200);
  assert.equal(rotated.json.pass.tokenVersion, 2);
  const newQr = rotated.json.pass.qrToken;
  assert.notEqual(newQr, oldQr);

  // Old screenshot must be rejected
  const verifyOld = await ctx.req('/api/passes/verify', {
    method: 'POST',
    headers: { Authorization: `Bearer ${admin.token}` },
    body: JSON.stringify({ qrToken: oldQr, routeCode: route.code }),
  });
  assert.equal(verifyOld.json.valid, false);
  assert.equal(verifyOld.json.result, 'REVOKED_TOKEN');

  // New rotated QR must succeed
  const verifyNew = await ctx.req('/api/passes/verify', {
    method: 'POST',
    headers: { Authorization: `Bearer ${admin.token}` },
    body: JSON.stringify({ qrToken: newQr, routeCode: route.code }),
  });
  assert.equal(verifyNew.json.valid, true);
  assert.equal(verifyNew.json.result, 'VALID');

  // Anti-passback blocks immediate second scan of period pass
  const passback = await ctx.req('/api/passes/verify', {
    method: 'POST',
    headers: { Authorization: `Bearer ${admin.token}` },
    body: JSON.stringify({ qrToken: newQr, routeCode: route.code }),
  });
  assert.equal(passback.json.valid, false);
  assert.equal(passback.json.result, 'PASSBACK_COOLDOWN');
});

test('prevents forged QR, RBAC bypass, freeze bypass, and concurrent double-redemption', async (t) => {
  const ctx = await startTestServer();
  t.after(() => ctx.close());

  const user = await login(ctx.req, 'alice@cloudpass.io', 'Pass1234!');
  const admin = await login(ctx.req, 'conductor@cloudpass.io', 'Admin1234!');
  const routesRes = await ctx.req('/api/routes');
  const route = routesRes.json.routes[0];

  const booked = await ctx.req('/api/passes/book', {
    method: 'POST',
    headers: { Authorization: `Bearer ${user.token}` },
    body: JSON.stringify({
      routeId: route.id,
      passType: 'SINGLE',
      passengerName: 'Alice Rivera',
      idLast4: '7744',
      paymentMethod: 'WALLET',
    }),
  });
  const qr = booked.json.pass.qrToken;
  const passCode = booked.json.pass.passCode;

  // Regular user cannot call conductor verify endpoint
  const unauthVerify = await ctx.req('/api/passes/verify', {
    method: 'POST',
    headers: { Authorization: `Bearer ${user.token}` },
    body: JSON.stringify({ qrToken: qr }),
  });
  assert.equal(unauthVerify.status, 403);

  // Altered signature rejected
  const forged = qr.slice(0, -1) + (qr.endsWith('A') ? 'B' : 'A');
  const forgedRes = await ctx.req('/api/passes/verify', {
    method: 'POST',
    headers: { Authorization: `Bearer ${admin.token}` },
    body: JSON.stringify({ qrToken: forged }),
  });
  assert.equal(forgedRes.json.valid, false);
  assert.equal(forgedRes.json.result, 'INVALID_SIGNATURE');

  // Freeze pass -> scan blocked -> restore pass
  const freeze = await ctx.req(`/api/passes/${passCode}/status`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${user.token}` },
    body: JSON.stringify({ status: 'SUSPENDED' }),
  });
  assert.equal(freeze.json.pass.status, 'SUSPENDED');

  const scanFrozen = await ctx.req('/api/passes/verify', {
    method: 'POST',
    headers: { Authorization: `Bearer ${admin.token}` },
    body: JSON.stringify({ qrToken: qr }),
  });
  assert.equal(scanFrozen.json.valid, false);
  assert.equal(scanFrozen.json.result, 'SUSPENDED');

  await ctx.req(`/api/passes/${passCode}/status`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${user.token}` },
    body: JSON.stringify({ status: 'ACTIVE' }),
  });

  // Fire 5 concurrent scans at the single-use ticket — EXACTLY 1 may succeed!
  const attempts = await Promise.all(
    Array.from({ length: 5 }, () =>
      ctx.req('/api/passes/verify', {
        method: 'POST',
        headers: { Authorization: `Bearer ${admin.token}` },
        body: JSON.stringify({ qrToken: qr, routeCode: route.code }),
      })
    )
  );
  const validCount = attempts.filter((r) => r.json.valid === true).length;
  const blockedCount = attempts.filter(
    (r) => r.json.valid === false && r.json.result === 'ALREADY_USED'
  ).length;
  assert.equal(validCount, 1);
  assert.equal(blockedCount, 4);
});

test('rate limiter returns 429 with Retry-After when flooded', async (t) => {
  const ctx = await startTestServer({ rateLimitMaxRequests: 5 });
  t.after(() => ctx.close());

  for (let i = 0; i < 5; i += 1) {
    const r = await ctx.req('/api/routes');
    assert.equal(r.status, 200);
  }
  const blocked = await ctx.req('/api/routes');
  assert.equal(blocked.status, 429);
  assert.ok(blocked.headers.get('retry-after'));
});

test('pure-JS QR generator produces valid matrix structure and SVG', () => {
  const token = 'BP1.BP-ABCD-2345.1.0123456789ABCDEF';
  const qr = generateQrMatrix(token);
  assert.equal(qr.version, 3); // 35 bytes fits in Version 3 (max 42 bytes at EC M)
  assert.equal(qr.size, 29);

  // Top-left finder corners must be dark
  assert.equal(qr.modules[0][0], 1);
  assert.equal(qr.modules[0][6], 1);
  assert.equal(qr.modules[6][0], 1);
  assert.equal(qr.modules[3][3], 1);
  // Dark module at (4*version + 9, 8)
  assert.equal(qr.modules[4 * qr.version + 9][8], 1);

  // Verify Reed-Solomon EC codeword count
  const ecc = rsComputeEcc([16, 32, 12, 86], 10);
  assert.equal(ecc.length, 10);

  const svg = generateQrSvg(token, { sizePx: 200, quietZone: 4 });
  assert.match(svg, /^<svg /);
  assert.match(svg, /viewBox="0 0 37 37"/);
  assert.match(svg, /<\/svg>$/);
});
