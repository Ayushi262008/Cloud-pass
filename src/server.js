'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { URL } = require('node:url');

const defaultConfig = require('./config');
const { createDatabase } = require('./db');
const MetricsRegistry = require('./metrics');
const { calculateAuthoritativeFare, detectClientPriceTampering } = require('./pricing');
const { generateQrSvg } = require('./qr');
const SlidingWindowRateLimiter = require('./rateLimiter');
const {
  generatePassCode,
  generateTokenNonce,
  hashPassword,
  maskIdLast4,
  parsePassQrToken,
  sanitizeText,
  signAuthToken,
  signPassQrToken,
  verifyAuthToken,
  verifyPassQrSignature,
  verifyPassword,
} = require('./security');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const VALID_PAYMENT_METHODS = new Set(['CARD', 'UPI', 'WALLET', 'NETBANKING']);
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function sendText(res, statusCode, body, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(statusCode, {
    'Content-Type': contentType,
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        const err = new Error('Payload too large');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        const err = new Error('Invalid JSON body');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

function setSecurityHeaders(res, instanceId) {
  res.setHeader('X-Instance-Id', instanceId);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' https://cdnjs.cloudflare.com; style-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com; img-src 'self' data: https://tile.openstreetmap.org; connect-src 'self'; frame-ancestors 'none'"
  );
  res.setHeader('Cache-Control', 'no-store');
}

function createApp(overrides = {}) {
  const config = { ...defaultConfig, ...overrides };
  const { db, withTransaction } = createDatabase(config.dbPath);
  const metrics = new MetricsRegistry(config.instanceId);
  const crowd = new Map();
  const globalLimiter = new SlidingWindowRateLimiter({
    windowMs: config.rateLimitWindowMs,
    maxRequests: config.rateLimitMaxRequests,
  });
  const authLimiter = new SlidingWindowRateLimiter({
    windowMs: config.rateLimitWindowMs,
    maxRequests: config.rateLimitAuthMax,
  });

  // Prepared statements
  const stmtFindUserByEmail = db.prepare('SELECT * FROM users WHERE lower(email) = lower(?)');
  const stmtFindUserById = db.prepare(
    'SELECT id, full_name, email, role, discount_profile, created_at FROM users WHERE id = ?'
  );
  const stmtInsertUser = db.prepare(`
    INSERT INTO users (full_name, email, password_hash, role, discount_profile, created_at)
    VALUES (?, ?, ?, 'USER', ?, ?)
  `);
  const stmtListRoutes = db.prepare(
    'SELECT id, code, name, origin, destination, distance_km, base_fare_cents, frequency_min, active_buses FROM routes WHERE is_active = 1 ORDER BY code ASC'
  );
  const stmtFindRouteById = db.prepare('SELECT * FROM routes WHERE id = ? AND is_active = 1');
  const stmtFindRouteByCode = db.prepare('SELECT * FROM routes WHERE upper(code) = upper(?) AND is_active = 1');
  const stmtInsertPass = db.prepare(`
    INSERT INTO passes (
      pass_code, user_id, route_id, pass_type, passenger_name, id_last4, status,
      payment_method, payment_ref, total_cents, currency, price_breakdown_json, pricing_hash,
      token_version, token_nonce, max_rides, rides_used, valid_from, valid_until, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?, ?, ?, 1, ?, ?, 0, ?, ?, ?, ?)
  `);
  const stmtFindPassByCode = db.prepare(`
    SELECT p.*, r.code AS route_code, r.name AS route_name, r.origin AS route_origin, r.destination AS route_destination
    FROM passes p
    JOIN routes r ON r.id = p.route_id
    WHERE p.pass_code = ?
  `);
  const stmtFindPassById = db.prepare(`
    SELECT p.*, r.code AS route_code, r.name AS route_name, r.origin AS route_origin, r.destination AS route_destination
    FROM passes p
    JOIN routes r ON r.id = p.route_id
    WHERE p.id = ?
  `);
  const stmtListPassesByUser = db.prepare(`
    SELECT p.*, r.code AS route_code, r.name AS route_name, r.origin AS route_origin, r.destination AS route_destination
    FROM passes p
    JOIN routes r ON r.id = p.route_id
    WHERE p.user_id = ?
    ORDER BY p.created_at DESC
  `);
  const stmtListAllPasses = db.prepare(`
    SELECT p.*, r.code AS route_code, r.name AS route_name, r.origin AS route_origin, r.destination AS route_destination
    FROM passes p
    JOIN routes r ON r.id = p.route_id
    ORDER BY p.created_at DESC
    LIMIT 100
  `);
  const stmtFindIdempotency = db.prepare(
    'SELECT pass_id FROM idempotency_keys WHERE user_id = ? AND idempotency_key = ?'
  );
  const stmtInsertIdempotency = db.prepare(
    'INSERT INTO idempotency_keys (user_id, idempotency_key, pass_id, created_at) VALUES (?, ?, ?, ?)'
  );
  const stmtRotateToken = db.prepare(
    'UPDATE passes SET token_version = token_version + 1, token_nonce = ?, updated_at = ? WHERE id = ? AND user_id = ?'
  );
  const stmtUpdateStatus = db.prepare(
    'UPDATE passes SET status = ?, updated_at = ? WHERE id = ?'
  );
  const stmtAtomicUseSinglePass = db.prepare(`
    UPDATE passes
    SET rides_used = rides_used + 1,
        status = 'USED',
        last_scanned_at = ?,
        last_scanned_route = ?,
        updated_at = ?
    WHERE id = ? AND status = 'ACTIVE' AND rides_used < max_rides
  `);
  const stmtRecordPeriodScan = db.prepare(`
    UPDATE passes
    SET rides_used = rides_used + 1,
        last_scanned_at = ?,
        last_scanned_route = ?,
        updated_at = ?
    WHERE id = ? AND status = 'ACTIVE'
  `);
  const stmtInsertScan = db.prepare(`
    INSERT INTO scan_logs (pass_id, pass_code, conductor_id, route_code, boarding_stop, result, reason, instance_id, scanned_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const stmtInsertAudit = db.prepare(`
    INSERT INTO audit_logs (event_type, severity, actor_user_id, actor_email, target_ref, details_json, instance_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const stmtListAuditAll = db.prepare(
    'SELECT * FROM audit_logs ORDER BY id DESC LIMIT 60'
  );
  const stmtListAuditByUser = db.prepare(
    'SELECT * FROM audit_logs WHERE actor_user_id = ? ORDER BY id DESC LIMIT 40'
  );
  const stmtListRecentScans = db.prepare(
    'SELECT * FROM scan_logs ORDER BY id DESC LIMIT 40'
  );

  function logAudit({ eventType, severity = 'INFO', actor = null, targetRef = null, details = {} }) {
    stmtInsertAudit.run(
      eventType,
      severity,
      actor ? actor.id : null,
      actor ? actor.email : null,
      targetRef,
      JSON.stringify(details),
      config.instanceId,
      new Date().toISOString()
    );
  }

  function formatUser(user) {
    return {
      id: user.id,
      fullName: user.full_name,
      email: user.email,
      role: user.role,
      discountProfile: user.discount_profile,
      createdAt: user.created_at,
    };
  }

  function formatPass(row, includeQr = true) {
    const qrToken = signPassQrToken({
      passCode: row.pass_code,
      tokenVersion: row.token_version,
      tokenNonce: row.token_nonce,
      userId: row.user_id,
      routeId: row.route_id,
    });
    const isExpired = new Date(row.valid_until).getTime() < Date.now();
    const effectiveStatus = row.status === 'ACTIVE' && isExpired ? 'EXPIRED' : row.status;

    const result = {
      id: row.id,
      passCode: row.pass_code,
      routeId: row.route_id,
      routeCode: row.route_code,
      routeName: row.route_name,
      routeOrigin: row.route_origin,
      routeDestination: row.route_destination,
      passType: row.pass_type,
      passengerName: row.passenger_name,
      idLast4: row.id_last4,
      status: effectiveStatus,
      storedStatus: row.status,
      paymentMethod: row.payment_method,
      paymentRef: row.payment_ref,
      totalCents: row.total_cents,
      currency: row.currency,
      priceBreakdown: JSON.parse(row.price_breakdown_json),
      pricingHash: row.pricing_hash,
      tokenVersion: row.token_version,
      maxRides: row.max_rides,
      ridesUsed: row.rides_used,
      validFrom: row.valid_from,
      validUntil: row.valid_until,
      lastScannedAt: row.last_scanned_at,
      lastScannedRoute: row.last_scanned_route,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      qrToken,
    };

    if (includeQr) {
      result.qrSvg = generateQrSvg(qrToken, { sizePx: 220, quietZone: 4 });
    }
    return result;
  }

  function getAuthUser(req) {
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) return null;
    const token = authHeader.slice(7).trim();
    const decoded = verifyAuthToken(token);
    if (!decoded || typeof decoded.sub !== 'number') return null;
    return stmtFindUserById.get(decoded.sub) || null;
  }

  function requireAuth(req, res) {
    const user = getAuthUser(req);
    if (!user) {
      sendJson(res, 401, { error: 'Authentication required. Please sign in.' });
      return null;
    }
    return user;
  }

  function resolveRoute(input) {
    if (input.routeId !== undefined && input.routeId !== null && input.routeId !== '') {
      const id = Number(input.routeId);
      if (Number.isInteger(id)) return stmtFindRouteById.get(id) || null;
    }
    if (input.routeCode) {
      return stmtFindRouteByCode.get(String(input.routeCode).trim()) || null;
    }
    return null;
  }

  function computeValidityWindow(startDateInput, durationHours) {
    let start = new Date();
    if (typeof startDateInput === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(startDateInput.trim())) {
      const [y, m, d] = startDateInput.trim().split('-').map(Number);
      start = new Date(Date.UTC(y, m - 1, d, 0, 0, 0));
      // If user selects today in UTC, preserve current timestamp so start isn't in the past
      const now = new Date();
      if (
        start.getUTCFullYear() === now.getUTCFullYear() &&
        start.getUTCMonth() === now.getUTCMonth() &&
        start.getUTCDate() === now.getUTCDate()
      ) {
        start = now;
      }
    }
    const end = new Date(start.getTime() + durationHours * 3600 * 1000);
    return { validFrom: start.toISOString(), validUntil: end.toISOString() };
  }

  function serveStatic(reqPath, res) {
    const normalized = reqPath === '/' ? '/index.html' : reqPath;
    const safePath = path.normalize(normalized).replace(/^(\.\.(\/|\\|$))+/, '');
    const filePath = path.join(PUBLIC_DIR, safePath);

    if (!filePath.startsWith(PUBLIC_DIR)) {
      sendText(res, 403, 'Forbidden');
      return;
    }

    fs.stat(filePath, (err, stat) => {
      if (err || !stat.isFile()) {
        // SPA fallback for extension-less routes
        if (!path.extname(safePath)) {
          const fallback = path.join(PUBLIC_DIR, 'index.html');
          fs.readFile(fallback, (readErr, data) => {
            if (readErr) {
              sendText(res, 404, 'Not Found');
              return;
            }
            res.writeHead(200, {
              'Content-Type': 'text/html; charset=utf-8',
              'Content-Length': data.length,
            });
            res.end(data);
          });
          return;
        }
        sendText(res, 404, 'Not Found');
        return;
      }

      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      fs.readFile(filePath, (readErr, data) => {
        if (readErr) {
          sendText(res, 500, 'Internal Server Error');
          return;
        }
        res.writeHead(200, {
          'Content-Type': contentType,
          'Content-Length': data.length,
          'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=300',
        });
        res.end(data);
      });
    });
  }

  async function handleApi(req, res, urlObj) {
    const method = req.method || 'GET';
    const pathname = urlObj.pathname;
    const ip = getClientIp(req);

    // Health and readiness probes bypass rate limiter so orchestrators never flap
    if (method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, {
        status: 'ok',
        service: 'cloud-bus-pass',
        instanceId: config.instanceId,
        uptimeSeconds: Math.floor((Date.now() - metrics.startedAt) / 1000),
        timestamp: new Date().toISOString(),
      });
      return 'GET /api/health';
    }

    if (method === 'GET' && pathname === '/api/ready') {
      try {
        db.prepare('SELECT 1 AS ok').get();
        sendJson(res, 200, { status: 'ready', db: 'ok', instanceId: config.instanceId });
      } catch (err) {
        sendJson(res, 503, { status: 'not_ready', db: 'error', error: err.message });
      }
      return 'GET /api/ready';
    }

    if (method === 'GET' && pathname === '/api/metrics') {
      sendText(res, 200, metrics.toPrometheusText(), 'text/plain; version=0.0.4; charset=utf-8');
      return 'GET /api/metrics';
    }

    // Apply sliding-window IP rate limit
    const limitResult = globalLimiter.check(ip);
    res.setHeader('X-RateLimit-Remaining', String(limitResult.remaining));
    if (!limitResult.allowed) {
      metrics.rateLimitBlocksTotal += 1;
      sendJson(
        res,
        429,
        { error: 'Too many requests. Please slow down and retry shortly.' },
        { 'Retry-After': String(limitResult.retryAfterSeconds) }
      );
      return pathname;
    }

    // System stats for Cloud & Scaling Dashboard
    if (method === 'GET' && pathname === '/api/system/stats') {
      const counts = db
        .prepare(
          `SELECT
            (SELECT COUNT(*) FROM users) AS users,
            (SELECT COUNT(*) FROM routes WHERE is_active = 1) AS routes,
            (SELECT COUNT(*) FROM passes) AS totalPasses,
            (SELECT COUNT(*) FROM passes WHERE status = 'ACTIVE') AS activePasses,
            (SELECT COUNT(*) FROM passes WHERE status = 'SUSPENDED') AS suspendedPasses,
            (SELECT COUNT(*) FROM scan_logs) AS totalScans,
            (SELECT COUNT(*) FROM scan_logs WHERE result != 'VALID') AS blockedScans,
            (SELECT COUNT(*) FROM audit_logs WHERE event_type = 'PRICE_TAMPER_ATTEMPT') AS priceTamperBlocks`
        )
        .get();
      sendJson(res, 200, {
        telemetry: metrics.getSnapshot(),
        database: counts,
        config: {
          passbackCooldownSeconds: config.passbackCooldownSeconds,
          rateLimitMaxRequests: config.rateLimitMaxRequests,
          rateLimitWindowMs: config.rateLimitWindowMs,
          currency: config.currency,
          taxRate: config.taxRate,
        },
      });
      return 'GET /api/system/stats';
    }

    // Auth endpoints
    if (method === 'POST' && pathname === '/api/auth/register') {
      const authLimit = authLimiter.check(`auth:${ip}`);
      if (!authLimit.allowed) {
        metrics.rateLimitBlocksTotal += 1;
        sendJson(
          res,
          429,
          { error: 'Too many authentication attempts. Try again shortly.' },
          { 'Retry-After': String(authLimit.retryAfterSeconds) }
        );
        return 'POST /api/auth/register';
      }

      const body = await readJsonBody(req);
      const fullName = sanitizeText(body.fullName, 80);
      const email = sanitizeText(body.email, 120).toLowerCase();
      const password = String(body.password || '');
      // Note: Role cannot be self-assigned! Always USER.
      // Discount profile defaults to STANDARD unless verified by system/demo selection.
      const requestedProfile = String(body.discountProfile || 'STANDARD').toUpperCase();
      const discountProfile = config.discountProfiles[requestedProfile]
        ? requestedProfile
        : 'STANDARD';

      if (fullName.length < 2) {
        sendJson(res, 400, { error: 'Full name must be at least 2 characters.' });
        return 'POST /api/auth/register';
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        sendJson(res, 400, { error: 'Please enter a valid email address.' });
        return 'POST /api/auth/register';
      }
      if (password.length < 8) {
        sendJson(res, 400, { error: 'Password must be at least 8 characters.' });
        return 'POST /api/auth/register';
      }

      const existing = stmtFindUserByEmail.get(email);
      if (existing) {
        sendJson(res, 409, { error: 'An account with this email already exists.' });
        return 'POST /api/auth/register';
      }

      const info = stmtInsertUser.run(
        fullName,
        email,
        hashPassword(password),
        discountProfile,
        new Date().toISOString()
      );
      const user = stmtFindUserById.get(Number(info.lastInsertRowid));
      const token = signAuthToken({ sub: user.id, email: user.email, role: user.role });

      logAudit({
        eventType: 'USER_REGISTERED',
        severity: 'INFO',
        actor: user,
        targetRef: `user:${user.id}`,
        details: { discountProfile },
      });

      sendJson(res, 201, { token, user: formatUser(user) });
      return 'POST /api/auth/register';
    }

    if (method === 'POST' && pathname === '/api/auth/login') {
      const authLimit = authLimiter.check(`auth:${ip}`);
      if (!authLimit.allowed) {
        metrics.rateLimitBlocksTotal += 1;
        sendJson(
          res,
          429,
          { error: 'Too many login attempts. Try again shortly.' },
          { 'Retry-After': String(authLimit.retryAfterSeconds) }
        );
        return 'POST /api/auth/login';
      }

      const body = await readJsonBody(req);
      const email = sanitizeText(body.email, 120).toLowerCase();
      const password = String(body.password || '');

      const userRecord = stmtFindUserByEmail.get(email);
      if (!userRecord || !verifyPassword(password, userRecord.password_hash)) {
        logAudit({
          eventType: 'LOGIN_FAILED',
          severity: 'WARN',
          targetRef: email || 'unknown',
          details: { ip },
        });
        sendJson(res, 401, { error: 'Invalid email or password.' });
        return 'POST /api/auth/login';
      }

      const user = stmtFindUserById.get(userRecord.id);
      const token = signAuthToken({ sub: user.id, email: user.email, role: user.role });
      logAudit({
        eventType: 'LOGIN_SUCCESS',
        severity: 'INFO',
        actor: user,
        targetRef: `user:${user.id}`,
        details: { role: user.role },
      });

      sendJson(res, 200, { token, user: formatUser(user) });
      return 'POST /api/auth/login';
    }

    if (method === 'GET' && pathname === '/api/auth/me') {
      const user = requireAuth(req, res);
      if (!user) return 'GET /api/auth/me';
      sendJson(res, 200, { user: formatUser(user) });
      return 'GET /api/auth/me';
    }

    // Public routes & fare catalog
    // Passenger crowd reports (kept in memory, expire after 30 minutes)
    if (pathname === '/api/crowd' && (method === 'GET' || method === 'POST')) {
      if (method === 'POST') {
        let raw = '';
        req.on('data', (c) => { raw += c; if (raw.length > 500) req.destroy(); });
        req.on('end', () => {
          try {
            const { route, level } = JSON.parse(raw);
            if (!/^K\d{3}$/.test(route) || !['empty', 'medium', 'full'].includes(level)) throw new Error('bad');
            crowd.set(route, { level, at: Date.now() });
            sendJson(res, 200, { ok: true });
          } catch {
            sendJson(res, 400, { error: 'Invalid report' });
          }
        });
      } else {
        const fresh = [...crowd].filter(([, v]) => Date.now() - v.at < 1800000);
        sendJson(res, 200, Object.fromEntries(fresh));
      }
      return `${method} /api/crowd`;
    }

    if (method === 'GET' && pathname === '/api/routes') {
      const routes = stmtListRoutes.all();
      sendJson(res, 200, {
        routes,
        passTypes: Object.values(config.passTypes),
        promoCodes: Object.values(config.promoCodes),
        currency: config.currency,
        taxRate: config.taxRate,
      });
      return 'GET /api/routes';
    }

    // Authoritative server-side pricing quote
    if (method === 'POST' && pathname === '/api/pricing/quote') {
      const body = await readJsonBody(req);
      const user = getAuthUser(req);
      const route = resolveRoute(body);
      if (!route) {
        sendJson(res, 404, { error: 'Selected route was not found.' });
        return 'POST /api/pricing/quote';
      }

      const tamperedFields = detectClientPriceTampering(body);
      if (tamperedFields.length > 0) {
        metrics.priceTamperBlocksTotal += 1;
        logAudit({
          eventType: 'PRICE_TAMPER_ATTEMPT',
          severity: 'HIGH',
          actor: user,
          targetRef: route.code,
          details: { source: 'quote', tamperedFields },
        });
      }

      const passType = String(body.passType || 'SINGLE').toUpperCase();
      const promoCode = sanitizeText(body.promoCode, 24).toUpperCase();
      const breakdown = calculateAuthoritativeFare({
        route,
        passType,
        discountProfile: user ? user.discount_profile : 'STANDARD',
        promoCode,
      });

      sendJson(res, 200, {
        quote: breakdown,
        tamperDetected: tamperedFields.length > 0,
        ignoredClientFields: tamperedFields.map((t) => t.field),
        promoApplied: Boolean(breakdown.promoCode),
        invalidPromo: Boolean(promoCode && !breakdown.promoCode),
      });
      return 'POST /api/pricing/quote';
    }

    // Idempotent, tamper-proof ticket/pass booking
    if (method === 'POST' && pathname === '/api/passes/book') {
      const user = requireAuth(req, res);
      if (!user) return 'POST /api/passes/book';

      const body = await readJsonBody(req);
      const idempotencyKey = sanitizeText(
        req.headers['idempotency-key'] || body.idempotencyKey || '',
        80
      );

      if (idempotencyKey) {
        const existingKey = stmtFindIdempotency.get(user.id, idempotencyKey);
        if (existingKey) {
          const existingPass = stmtFindPassById.get(existingKey.pass_id);
          if (existingPass) {
            sendJson(res, 200, {
              pass: formatPass(existingPass, true),
              idempotentReplay: true,
              message: 'Duplicate request safely deduplicated — no double charge.',
            });
            return 'POST /api/passes/book';
          }
        }
      }

      const route = resolveRoute(body);
      if (!route) {
        sendJson(res, 404, { error: 'Selected route was not found.' });
        return 'POST /api/passes/book';
      }

      const tamperedFields = detectClientPriceTampering(body);
      if (tamperedFields.length > 0) {
        metrics.priceTamperBlocksTotal += 1;
        logAudit({
          eventType: 'PRICE_TAMPER_ATTEMPT',
          severity: 'HIGH',
          actor: user,
          targetRef: route.code,
          details: { source: 'book', tamperedFields },
        });
      }

      const passType = String(body.passType || 'SINGLE').toUpperCase();
      if (!config.passTypes[passType]) {
        sendJson(res, 400, { error: 'Invalid pass type.' });
        return 'POST /api/passes/book';
      }

      const passengerName = sanitizeText(body.passengerName || user.full_name, 80);
      if (passengerName.length < 2) {
        sendJson(res, 400, { error: 'Passenger name is required.' });
        return 'POST /api/passes/book';
      }

      const idLast4 = maskIdLast4(body.idLast4 || '0000');
      const paymentMethod = String(body.paymentMethod || 'CARD').toUpperCase();
      if (!VALID_PAYMENT_METHODS.has(paymentMethod)) {
        sendJson(res, 400, { error: 'Unsupported payment method.' });
        return 'POST /api/passes/book';
      }

      const promoCode = sanitizeText(body.promoCode, 24).toUpperCase();
      const breakdown = calculateAuthoritativeFare({
        route,
        passType,
        discountProfile: user.discount_profile,
        promoCode,
      });

      const { validFrom, validUntil } = computeValidityWindow(
        body.startDate,
        breakdown.durationHours
      );

      const createdPass = withTransaction(() => {
        if (idempotencyKey) {
          const dup = stmtFindIdempotency.get(user.id, idempotencyKey);
          if (dup) {
            return { pass: stmtFindPassById.get(dup.pass_id), replayed: true };
          }
        }

        const now = new Date().toISOString();
        const passCode = generatePassCode();
        const tokenNonce = generateTokenNonce();
        const paymentRef = `PAY-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

        const info = stmtInsertPass.run(
          passCode,
          user.id,
          route.id,
          passType,
          passengerName,
          idLast4,
          paymentMethod,
          paymentRef,
          breakdown.totalCents,
          breakdown.currency,
          JSON.stringify(breakdown),
          breakdown.pricingHash,
          tokenNonce,
          breakdown.maxRides,
          validFrom,
          validUntil,
          now,
          now
        );

        const passId = Number(info.lastInsertRowid);
        if (idempotencyKey) {
          stmtInsertIdempotency.run(user.id, idempotencyKey, passId, now);
        }

        return { pass: stmtFindPassById.get(passId), replayed: false };
      });

      if (createdPass.replayed) {
        sendJson(res, 200, {
          pass: formatPass(createdPass.pass, true),
          idempotentReplay: true,
        });
        return 'POST /api/passes/book';
      }

      metrics.bookingsTotal += 1;
      logAudit({
        eventType: 'PASS_BOOKED',
        severity: 'INFO',
        actor: user,
        targetRef: createdPass.pass.pass_code,
        details: {
          routeCode: route.code,
          passType,
          totalCents: breakdown.totalCents,
          tamperAttemptIgnored: tamperedFields.length > 0,
        },
      });

      sendJson(res, 201, {
        pass: formatPass(createdPass.pass, true),
        idempotentReplay: false,
        tamperDetected: tamperedFields.length > 0,
        ignoredClientFields: tamperedFields.map((t) => t.field),
      });
      return 'POST /api/passes/book';
    }

    // Retrieve user's cloud-synced passes (prevents ticket loss!)
    if (method === 'GET' && pathname === '/api/passes') {
      const user = requireAuth(req, res);
      if (!user) return 'GET /api/passes';
      const scope = urlObj.searchParams.get('scope');
      const rows =
        user.role === 'ADMIN' && scope === 'all'
          ? stmtListAllPasses.all()
          : stmtListPassesByUser.all(user.id);
      const passes = rows.map((row) => formatPass(row, true));
      sendJson(res, 200, { passes });
      return 'GET /api/passes';
    }

    // Conductor pass verification (signature + expiry + revocation + anti-passback + atomic single-use)
    if (method === 'POST' && pathname === '/api/passes/verify') {
      const user = requireAuth(req, res);
      if (!user) return 'POST /api/passes/verify';
      if (user.role !== 'ADMIN') {
        sendJson(res, 403, { error: 'Conductor/Admin role required to verify passes.' });
        return 'POST /api/passes/verify';
      }

      const body = await readJsonBody(req);
      const qrToken = sanitizeText(body.qrToken, 120);
      const routeCode = sanitizeText(body.routeCode, 20).toUpperCase();
      const boardingStop = sanitizeText(body.boardingStop || 'Main Gate', 80);
      const now = new Date().toISOString();
      metrics.verificationsTotal += 1;

      const parsed = parsePassQrToken(qrToken);
      if (!parsed) {
        metrics.verificationFailuresTotal += 1;
        stmtInsertScan.run(
          null,
          null,
          user.id,
          routeCode || null,
          boardingStop,
          'INVALID_FORMAT',
          'Malformed QR payload — rejected before lookup.',
          config.instanceId,
          now
        );
        logAudit({
          eventType: 'VERIFY_INVALID_FORMAT',
          severity: 'WARN',
          actor: user,
          targetRef: qrToken.slice(0, 32),
          details: { boardingStop },
        });
        sendJson(res, 200, {
          valid: false,
          result: 'INVALID_FORMAT',
          reason: 'Malformed or counterfeit QR token format.',
        });
        return 'POST /api/passes/verify';
      }

      const passRecord = stmtFindPassByCode.get(parsed.passCode);
      if (!passRecord) {
        metrics.verificationFailuresTotal += 1;
        stmtInsertScan.run(
          null,
          parsed.passCode,
          user.id,
          routeCode || null,
          boardingStop,
          'NOT_FOUND',
          'Pass code does not exist in cloud ledger.',
          config.instanceId,
          now
        );
        sendJson(res, 200, {
          valid: false,
          result: 'NOT_FOUND',
          reason: 'Pass not found in the cloud database.',
        });
        return 'POST /api/passes/verify';
      }

      // 1. Check rotating token version (detects rotated/old screenshots after lost device)
      if (passRecord.token_version !== parsed.tokenVersion) {
        metrics.verificationFailuresTotal += 1;
        stmtInsertScan.run(
          passRecord.id,
          passRecord.pass_code,
          user.id,
          routeCode || passRecord.route_code,
          boardingStop,
          'REVOKED_TOKEN',
          `Old QR version v${parsed.tokenVersion} rejected (active v${passRecord.token_version}).`,
          config.instanceId,
          now
        );
        logAudit({
          eventType: 'VERIFY_STALE_TOKEN',
          severity: 'HIGH',
          actor: user,
          targetRef: passRecord.pass_code,
          details: { presentedVersion: parsed.tokenVersion, currentVersion: passRecord.token_version },
        });
        sendJson(res, 200, {
          valid: false,
          result: 'REVOKED_TOKEN',
          reason: `This QR code was revoked (owner rotated to v${passRecord.token_version}).`,
        });
        return 'POST /api/passes/verify';
      }

      // 2. Cryptographic HMAC signature verification
      if (!verifyPassQrSignature(passRecord, parsed)) {
        metrics.verificationFailuresTotal += 1;
        stmtInsertScan.run(
          passRecord.id,
          passRecord.pass_code,
          user.id,
          routeCode || passRecord.route_code,
          boardingStop,
          'INVALID_SIGNATURE',
          'HMAC-SHA256 signature mismatch — possible forgery.',
          config.instanceId,
          now
        );
        logAudit({
          eventType: 'VERIFY_FORGED_QR',
          severity: 'HIGH',
          actor: user,
          targetRef: passRecord.pass_code,
          details: { boardingStop, routeCode },
        });
        sendJson(res, 200, {
          valid: false,
          result: 'INVALID_SIGNATURE',
          reason: 'Cryptographic signature mismatch — forged or altered ticket!',
        });
        return 'POST /api/passes/verify';
      }

      // 3. Route match check (optional if conductor specifies route)
      if (routeCode && routeCode !== passRecord.route_code) {
        metrics.verificationFailuresTotal += 1;
        stmtInsertScan.run(
          passRecord.id,
          passRecord.pass_code,
          user.id,
          routeCode,
          boardingStop,
          'WRONG_ROUTE',
          `Pass valid for ${passRecord.route_code}, scanned on ${routeCode}.`,
          config.instanceId,
          now
        );
        sendJson(res, 200, {
          valid: false,
          result: 'WRONG_ROUTE',
          reason: `Wrong route: pass is bound to ${passRecord.route_code} (${passRecord.route_name}).`,
        });
        return 'POST /api/passes/verify';
      }

      // 4. Status & validity checks
      if (passRecord.status === 'SUSPENDED') {
        metrics.verificationFailuresTotal += 1;
        stmtInsertScan.run(
          passRecord.id,
          passRecord.pass_code,
          user.id,
          routeCode || passRecord.route_code,
          boardingStop,
          'SUSPENDED',
          'Pass frozen/reported stolen by owner.',
          config.instanceId,
          now
        );
        sendJson(res, 200, {
          valid: false,
          result: 'SUSPENDED',
          reason: 'Pass has been frozen/reported stolen by the owner.',
        });
        return 'POST /api/passes/verify';
      }

      const nowMs = Date.now();
      const validFromMs = new Date(passRecord.valid_from).getTime();
      const validUntilMs = new Date(passRecord.valid_until).getTime();

      if (nowMs < validFromMs) {
        metrics.verificationFailuresTotal += 1;
        stmtInsertScan.run(
          passRecord.id,
          passRecord.pass_code,
          user.id,
          routeCode || passRecord.route_code,
          boardingStop,
          'NOT_YET_VALID',
          `Valid starting ${passRecord.valid_from}.`,
          config.instanceId,
          now
        );
        sendJson(res, 200, {
          valid: false,
          result: 'NOT_YET_VALID',
          reason: `Pass is not active until ${new Date(passRecord.valid_from).toUTCString()}.`,
        });
        return 'POST /api/passes/verify';
      }

      if (nowMs > validUntilMs) {
        metrics.verificationFailuresTotal += 1;
        stmtInsertScan.run(
          passRecord.id,
          passRecord.pass_code,
          user.id,
          routeCode || passRecord.route_code,
          boardingStop,
          'EXPIRED',
          `Pass expired at ${passRecord.valid_until}.`,
          config.instanceId,
          now
        );
        sendJson(res, 200, {
          valid: false,
          result: 'EXPIRED',
          reason: 'Pass validity window has expired.',
        });
        return 'POST /api/passes/verify';
      }

      // 5. Atomic redemption for SINGLE passes or anti-passback cooldown for period passes
      const outcome = withTransaction(() => {
        const fresh = stmtFindPassById.get(passRecord.id);
        if (fresh.status !== 'ACTIVE') {
          return {
            valid: false,
            result: fresh.status === 'USED' ? 'ALREADY_USED' : fresh.status,
            reason:
              fresh.status === 'USED'
                ? 'Single-ride ticket was already redeemed — replay attack blocked!'
                : `Pass status is ${fresh.status}.`,
          };
        }

        if (fresh.max_rides !== null) {
          const updateInfo = stmtAtomicUseSinglePass.run(
            now,
            routeCode || fresh.route_code,
            now,
            fresh.id
          );
          if (updateInfo.changes === 0) {
            return {
              valid: false,
              result: 'ALREADY_USED',
              reason: 'Single-ride ticket was already redeemed concurrently!',
            };
          }
          return {
            valid: true,
            result: 'VALID',
            reason: 'Authentic single-ride ticket verified and redeemed.',
            updated: stmtFindPassById.get(fresh.id),
          };
        }

        // Period pass: enforce anti-passback cooldown to prevent pass sharing
        if (fresh.last_scanned_at) {
          const elapsedSec = Math.floor((nowMs - new Date(fresh.last_scanned_at).getTime()) / 1000);
          if (elapsedSec < config.passbackCooldownSeconds) {
            const waitSec = config.passbackCooldownSeconds - elapsedSec;
            return {
              valid: false,
              result: 'PASSBACK_COOLDOWN',
              reason: `Anti-passback active: recently scanned ${elapsedSec}s ago. Retry in ${waitSec}s.`,
            };
          }
        }

        stmtRecordPeriodScan.run(now, routeCode || fresh.route_code, now, fresh.id);
        return {
          valid: true,
          result: 'VALID',
          reason: `Authentic ${fresh.pass_type} pass verified for ${fresh.passenger_name}.`,
          updated: stmtFindPassById.get(fresh.id),
        };
      });

      stmtInsertScan.run(
        passRecord.id,
        passRecord.pass_code,
        user.id,
        routeCode || passRecord.route_code,
        boardingStop,
        outcome.result,
        outcome.reason,
        config.instanceId,
        now
      );

      if (!outcome.valid) {
        metrics.verificationFailuresTotal += 1;
        logAudit({
          eventType: `VERIFY_${outcome.result}`,
          severity: outcome.result === 'ALREADY_USED' || outcome.result === 'PASSBACK_COOLDOWN' ? 'HIGH' : 'WARN',
          actor: user,
          targetRef: passRecord.pass_code,
          details: { boardingStop, routeCode, reason: outcome.reason },
        });
        sendJson(res, 200, {
          valid: false,
          result: outcome.result,
          reason: outcome.reason,
          passCode: passRecord.pass_code,
        });
        return 'POST /api/passes/verify';
      }

      logAudit({
        eventType: 'VERIFY_SUCCESS',
        severity: 'INFO',
        actor: user,
        targetRef: passRecord.pass_code,
        details: { boardingStop, routeCode: routeCode || passRecord.route_code },
      });

      sendJson(res, 200, {
        valid: true,
        result: 'VALID',
        reason: outcome.reason,
        pass: {
          passCode: outcome.updated.pass_code,
          passengerName: outcome.updated.passenger_name,
          idLast4: outcome.updated.id_last4,
          routeCode: outcome.updated.route_code,
          routeName: outcome.updated.route_name,
          passType: outcome.updated.pass_type,
          status: outcome.updated.status,
          ridesUsed: outcome.updated.rides_used,
          maxRides: outcome.updated.max_rides,
          validUntil: outcome.updated.valid_until,
          tokenVersion: outcome.updated.token_version,
        },
      });
      return 'POST /api/passes/verify';
    }

    // Rotate QR token (lost device recovery)
    const rotateMatch = pathname.match(/^\/api\/passes\/(BP-[A-Z0-9]{4}-[A-Z0-9]{4})\/rotate$/);
    if (method === 'POST' && rotateMatch) {
      const user = requireAuth(req, res);
      if (!user) return 'POST /api/passes/:code/rotate';

      const passRecord = stmtFindPassByCode.get(rotateMatch[1]);
      if (!passRecord) {
        sendJson(res, 404, { error: 'Pass not found.' });
        return 'POST /api/passes/:code/rotate';
      }
      if (passRecord.user_id !== user.id) {
        sendJson(res, 403, { error: 'Only the pass owner can rotate its QR token.' });
        return 'POST /api/passes/:code/rotate';
      }
      if (passRecord.status === 'USED') {
        sendJson(res, 400, { error: 'Cannot rotate QR token on an already-used pass.' });
        return 'POST /api/passes/:code/rotate';
      }

      const newNonce = generateTokenNonce();
      stmtRotateToken.run(newNonce, new Date().toISOString(), passRecord.id, user.id);
      const updated = stmtFindPassById.get(passRecord.id);
      metrics.tokenRotationsTotal += 1;

      logAudit({
        eventType: 'QR_TOKEN_ROTATED',
        severity: 'INFO',
        actor: user,
        targetRef: passRecord.pass_code,
        details: { newTokenVersion: updated.token_version },
      });

      sendJson(res, 200, {
        pass: formatPass(updated, true),
        message: `Previous QR code invalidated. Active pass upgraded to token v${updated.token_version}.`,
      });
      return 'POST /api/passes/:code/rotate';
    }

    // Freeze/suspend (report stolen) or restore pass
    const statusMatch = pathname.match(/^\/api\/passes\/(BP-[A-Z0-9]{4}-[A-Z0-9]{4})\/status$/);
    if (method === 'POST' && statusMatch) {
      const user = requireAuth(req, res);
      if (!user) return 'POST /api/passes/:code/status';

      const passRecord = stmtFindPassByCode.get(statusMatch[1]);
      if (!passRecord) {
        sendJson(res, 404, { error: 'Pass not found.' });
        return 'POST /api/passes/:code/status';
      }
      if (passRecord.user_id !== user.id && user.role !== 'ADMIN') {
        sendJson(res, 403, { error: 'You are not authorized to change this pass status.' });
        return 'POST /api/passes/:code/status';
      }

      const body = await readJsonBody(req);
      const targetStatus = String(body.status || '').toUpperCase();
      if (!['SUSPENDED', 'ACTIVE'].includes(targetStatus)) {
        sendJson(res, 400, { error: 'Status must be SUSPENDED or ACTIVE.' });
        return 'POST /api/passes/:code/status';
      }
      if (passRecord.status === 'USED') {
        sendJson(res, 400, { error: 'Already-used single-ride passes cannot be modified.' });
        return 'POST /api/passes/:code/status';
      }

      stmtUpdateStatus.run(targetStatus, new Date().toISOString(), passRecord.id);
      const updated = stmtFindPassById.get(passRecord.id);

      logAudit({
        eventType: targetStatus === 'SUSPENDED' ? 'PASS_SUSPENDED' : 'PASS_RESTORED',
        severity: targetStatus === 'SUSPENDED' ? 'WARN' : 'INFO',
        actor: user,
        targetRef: passRecord.pass_code,
        details: { previousStatus: passRecord.status, newStatus: targetStatus },
      });

      sendJson(res, 200, { pass: formatPass(updated, true) });
      return 'POST /api/passes/:code/status';
    }

    // Single pass lookup
    const passMatch = pathname.match(/^\/api\/passes\/(BP-[A-Z0-9]{4}-[A-Z0-9]{4})$/);
    if (method === 'GET' && passMatch) {
      const user = requireAuth(req, res);
      if (!user) return 'GET /api/passes/:code';

      const passRecord = stmtFindPassByCode.get(passMatch[1]);
      if (!passRecord) {
        sendJson(res, 404, { error: 'Pass not found.' });
        return 'GET /api/passes/:code';
      }
      if (passRecord.user_id !== user.id && user.role !== 'ADMIN') {
        sendJson(res, 403, { error: 'You are not authorized to view this pass.' });
        return 'GET /api/passes/:code';
      }

      sendJson(res, 200, { pass: formatPass(passRecord, true) });
      return 'GET /api/passes/:code';
    }

    // Audit & scan logs
    if (method === 'GET' && pathname === '/api/audit') {
      const user = requireAuth(req, res);
      if (!user) return 'GET /api/audit';
      const rows = user.role === 'ADMIN' ? stmtListAuditAll.all() : stmtListAuditByUser.all(user.id);
      sendJson(res, 200, {
        scope: user.role === 'ADMIN' ? 'global' : 'personal',
        logs: rows.map((row) => ({
          id: row.id,
          eventType: row.event_type,
          severity: row.severity,
          actorEmail: row.actor_email,
          targetRef: row.target_ref,
          details: JSON.parse(row.details_json),
          instanceId: row.instance_id,
          createdAt: row.created_at,
        })),
      });
      return 'GET /api/audit';
    }

    if (method === 'GET' && pathname === '/api/scans') {
      const user = requireAuth(req, res);
      if (!user) return 'GET /api/scans';
      if (user.role !== 'ADMIN') {
        sendJson(res, 403, { error: 'Conductor/Admin role required to inspect scan logs.' });
        return 'GET /api/scans';
      }
      sendJson(res, 200, { scans: stmtListRecentScans.all() });
      return 'GET /api/scans';
    }

    sendJson(res, 404, { error: 'API endpoint not found.' });
    return 'API 404';
  }

  const server = http.createServer(async (req, res) => {
    const start = process.hrtime.bigint();
    metrics.onRequestStart();
    setSecurityHeaders(res, config.instanceId);

    let routeKey = 'static';
    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
      metrics.onRequestFinish({
        method: req.method || 'GET',
        routeKey,
        statusCode: res.statusCode,
        durationMs,
      });
    });

    try {
      const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      if (urlObj.pathname.startsWith('/api/')) {
        routeKey = await handleApi(req, res, urlObj);
      } else {
        serveStatic(urlObj.pathname, res);
      }
    } catch (err) {
      const status = err.statusCode || 500;
      if (status >= 500) {
        console.error(`[${config.instanceId}] Unhandled error:`, err);
      }
      if (!res.headersSent) {
        sendJson(res, status, { error: status >= 500 ? 'Internal server error.' : err.message });
      }
    }
  });

  function close() {
    globalLimiter.close();
    authLimiter.close();
    return new Promise((resolve) => {
      server.close(() => {
        try {
          db.close();
        } catch {
          // Ignore already closed DB
        }
        resolve();
      });
    });
  }

  return { server, db, metrics, config, close };
}

if (require.main === module) {
  const app = createApp();
  app.server.listen(app.config.port, app.config.host, () => {
    console.log(
      `CloudPass server listening on http://localhost:${app.config.port} (instance: ${app.config.instanceId})`
    );
    if (app.config.usingDefaultSecret && app.config.nodeEnv === 'production') {
      console.warn('WARNING: APP_SECRET is not set! Configure a shared secret for multi-instance deployments.');
    }
  });

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}, draining connections gracefully...`);
    await app.close();
    process.exit(0);
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

module.exports = { createApp };
