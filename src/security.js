'use strict';

const crypto = require('node:crypto');
const config = require('./config');

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function verifyPassword(password, storedHash) {
  if (typeof storedHash !== 'string' || !storedHash.startsWith('scrypt$')) {
    return false;
  }
  const parts = storedHash.split('$');
  if (parts.length !== 3) return false;
  const [, salt, originalHex] = parts;
  const derived = crypto.scryptSync(String(password), salt, 64);
  const original = Buffer.from(originalHex, 'hex');
  if (derived.length !== original.length) return false;
  return crypto.timingSafeEqual(derived, original);
}

function base64UrlEncode(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function base64UrlDecode(input) {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  return Buffer.from(padded + '='.repeat(padLen), 'base64').toString('utf8');
}

function hmacHex(message, secret = config.appSecret) {
  return crypto.createHmac('sha256', secret).update(message).digest('hex');
}

function safeEqualString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Stateless HMAC-SHA256 signed session token (safe across horizontally scaled instances).
 */
function signAuthToken(payload, ttlSeconds = config.tokenTtlSeconds) {
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const now = Math.floor(Date.now() / 1000);
  const body = base64UrlEncode(
    JSON.stringify({
      ...payload,
      iat: now,
      exp: now + ttlSeconds,
      jti: crypto.randomBytes(8).toString('hex'),
    })
  );
  const signature = base64UrlEncode(
    crypto.createHmac('sha256', config.appSecret).update(`${header}.${body}`).digest()
  );
  return `${header}.${body}.${signature}`;
}

function verifyAuthToken(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  const expectedSig = base64UrlEncode(
    crypto.createHmac('sha256', config.appSecret).update(`${header}.${body}`).digest()
  );
  if (!safeEqualString(sig, expectedSig)) return null;
  try {
    const decoded = JSON.parse(base64UrlDecode(body));
    const now = Math.floor(Date.now() / 1000);
    if (typeof decoded.exp !== 'number' || decoded.exp < now) return null;
    return decoded;
  } catch {
    return null;
  }
}

function generatePassCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(8);
  let suffix = '';
  for (let i = 0; i < 8; i += 1) {
    suffix += chars[bytes[i] % chars.length];
  }
  return `BP-${suffix.slice(0, 4)}-${suffix.slice(4)}`;
}

function generateTokenNonce() {
  return crypto.randomBytes(12).toString('hex');
}

/**
 * Compact signed QR token format:
 *   BP1.<passCode>.<tokenVersion>.<sig16>
 * Short enough (~36 chars) to render cleanly in a Version 3 QR code while carrying
 * 64-bit truncated HMAC-SHA256 bound to the server-side rotating token nonce.
 */
function signPassQrToken({ passCode, tokenVersion, tokenNonce, userId, routeId }) {
  const message = `BP1|${passCode}|${tokenVersion}|${tokenNonce}|${userId}|${routeId}`;
  const sig = hmacHex(message).slice(0, 16).toUpperCase();
  return `BP1.${passCode}.${tokenVersion}.${sig}`;
}

function parsePassQrToken(token) {
  if (typeof token !== 'string') return null;
  const trimmed = token.trim();
  const parts = trimmed.split('.');
  if (parts.length !== 4 || parts[0] !== 'BP1') return null;
  const [, passCode, versionStr, sig] = parts;
  if (!/^BP-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(passCode)) return null;
  if (!/^\d+$/.test(versionStr)) return null;
  if (!/^[A-F0-9]{16}$/i.test(sig)) return null;
  return {
    passCode,
    tokenVersion: Number(versionStr),
    signature: sig.toUpperCase(),
  };
}

function verifyPassQrSignature(passRecord, parsed) {
  if (!passRecord || !parsed) return false;
  if (passRecord.token_version !== parsed.tokenVersion) return false;
  const expected = signPassQrToken({
    passCode: passRecord.pass_code,
    tokenVersion: passRecord.token_version,
    tokenNonce: passRecord.token_nonce,
    userId: passRecord.user_id,
    routeId: passRecord.route_id,
  });
  const expectedParts = expected.split('.');
  return safeEqualString(parsed.signature, expectedParts[3]);
}

function computePricingHash(breakdown) {
  const canonical = JSON.stringify({
    routeId: breakdown.routeId,
    passType: breakdown.passType,
    baseFareCents: breakdown.baseFareCents,
    multiplier: breakdown.multiplier,
    subtotalCents: breakdown.subtotalCents,
    discountCents: breakdown.discountCents,
    promoDiscountCents: breakdown.promoDiscountCents,
    taxCents: breakdown.taxCents,
    totalCents: breakdown.totalCents,
    currency: breakdown.currency,
  });
  return hmacHex(`PRICE|${canonical}`);
}

function maskIdLast4(raw) {
  const cleaned = String(raw || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  if (cleaned.length < 4) return 'XXXX';
  return cleaned.slice(-4);
}

function sanitizeText(value, maxLen = 120) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, maxLen);
}

module.exports = {
  hashPassword,
  verifyPassword,
  signAuthToken,
  verifyAuthToken,
  generatePassCode,
  generateTokenNonce,
  signPassQrToken,
  parsePassQrToken,
  verifyPassQrSignature,
  computePricingHash,
  safeEqualString,
  maskIdLast4,
  sanitizeText,
};
