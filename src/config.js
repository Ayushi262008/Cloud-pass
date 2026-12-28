'use strict';

const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');

const APP_SECRET =
  process.env.APP_SECRET ||
  crypto
    .createHash('sha256')
    .update(`cloudpass-dev-secret-${os.hostname()}-${process.cwd()}`)
    .digest('hex');

const PASS_TYPES = Object.freeze({
  SINGLE: {
    code: 'SINGLE',
    label: 'Single Ride',
    multiplier: 1,
    durationHours: 24,
    maxRides: 1,
    description: 'Valid for 1 boarding within 24 hours of start date.',
  },
  DAILY: {
    code: 'DAILY',
    label: 'Daily Pass',
    multiplier: 2.2,
    durationHours: 24,
    maxRides: null,
    description: 'Unlimited rides on the selected route for 24 hours.',
  },
  WEEKLY: {
    code: 'WEEKLY',
    label: 'Weekly Pass',
    multiplier: 9.5,
    durationHours: 24 * 7,
    maxRides: null,
    description: 'Unlimited rides on the selected route for 7 days.',
  },
  MONTHLY: {
    code: 'MONTHLY',
    label: 'Monthly Pass',
    multiplier: 30,
    durationHours: 24 * 30,
    maxRides: null,
    description: 'Unlimited rides on the selected route for 30 days.',
  },
});

const DISCOUNT_PROFILES = Object.freeze({
  STANDARD: { code: 'STANDARD', label: 'Standard', discountRate: 0 },
  STUDENT: { code: 'STUDENT', label: 'Student (Verified)', discountRate: 0.25 },
  SENIOR: { code: 'SENIOR', label: 'Senior 60+ (Verified)', discountRate: 0.3 },
});

const PROMO_CODES = Object.freeze({
  CLOUD10: { code: 'CLOUD10', discountRate: 0.1, label: '10% Cloud Launch Promo' },
  COMMUTE5: { code: 'COMMUTE5', discountRate: 0.05, label: '5% Off-Peak Commute' },
});

const config = Object.freeze({
  port: Number(process.env.PORT || 3000),
  host: process.env.HOST || '0.0.0.0',
  nodeEnv: process.env.NODE_ENV || 'development',
  instanceId: process.env.INSTANCE_ID || os.hostname(),
  dbPath: process.env.DB_PATH || path.join(__dirname, '..', 'data', 'cloudpass.sqlite'),
  appSecret: APP_SECRET,
  usingDefaultSecret: !process.env.APP_SECRET,
  tokenTtlSeconds: Number(process.env.TOKEN_TTL_SECONDS || 60 * 60 * 12),
  passbackCooldownSeconds: Number(process.env.PASSBACK_COOLDOWN_SECONDS || 600),
  rateLimitWindowMs: Number(process.env.RATE_LIMIT_WINDOW_MS || 60_000),
  rateLimitMaxRequests: Number(process.env.RATE_LIMIT_MAX_REQUESTS || 240),
  rateLimitAuthMax: Number(process.env.RATE_LIMIT_AUTH_MAX || 40),
  taxRate: Number(process.env.TAX_RATE || 0.05),
  currency: process.env.CURRENCY || 'INR',
  passTypes: PASS_TYPES,
  discountProfiles: DISCOUNT_PROFILES,
  promoCodes: PROMO_CODES,
});

module.exports = config;
