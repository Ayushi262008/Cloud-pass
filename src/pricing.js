'use strict';

const config = require('./config');
const { computePricingHash } = require('./security');

const TAMPER_FIELDS = ['price', 'amount', 'fare', 'total', 'totalCents', 'discount', 'discountRate', 'tax'];

/**
 * Detects if a client attempted to inject authoritative pricing fields.
 */
function detectClientPriceTampering(body) {
  if (!body || typeof body !== 'object') return [];
  const flagged = [];
  for (const field of TAMPER_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(body, field) && body[field] !== undefined && body[field] !== null && body[field] !== '') {
      flagged.push({ field, suppliedValue: body[field] });
    }
  }
  return flagged;
}

/**
 * Authoritative server-side pricing engine.
 * Never trusts client-provided fares, totals, taxes, or discount percentages.
 */
function calculateAuthoritativeFare({ route, passType, discountProfile, promoCode }) {
  if (!route) {
    const err = new Error('Route not found');
    err.statusCode = 404;
    throw err;
  }

  const typeConfig = config.passTypes[passType];
  if (!typeConfig) {
    const err = new Error('Invalid pass type');
    err.statusCode = 400;
    throw err;
  }

  const profileKey = config.discountProfiles[discountProfile] ? discountProfile : 'STANDARD';
  const profile = config.discountProfiles[profileKey];

  const baseFareCents = Number(route.base_fare_cents);
  const subtotalCents = Math.round(baseFareCents * typeConfig.multiplier);
  const discountCents = Math.round(subtotalCents * profile.discountRate);
  const afterProfileCents = subtotalCents - discountCents;

  let appliedPromo = null;
  let promoDiscountCents = 0;
  if (promoCode && typeof promoCode === 'string') {
    const normalized = promoCode.trim().toUpperCase();
    if (normalized && config.promoCodes[normalized]) {
      appliedPromo = config.promoCodes[normalized];
      promoDiscountCents = Math.round(afterProfileCents * appliedPromo.discountRate);
    }
  }

  const taxableCents = Math.max(0, afterProfileCents - promoDiscountCents);
  const taxCents = Math.round(taxableCents * config.taxRate);
  const totalCents = taxableCents + taxCents;

  const breakdown = {
    routeId: route.id,
    routeCode: route.code,
    routeName: route.name,
    passType: typeConfig.code,
    passTypeLabel: typeConfig.label,
    durationHours: typeConfig.durationHours,
    maxRides: typeConfig.maxRides,
    baseFareCents,
    multiplier: typeConfig.multiplier,
    subtotalCents,
    discountProfile: profile.code,
    discountProfileLabel: profile.label,
    discountRate: profile.discountRate,
    discountCents,
    promoCode: appliedPromo ? appliedPromo.code : null,
    promoLabel: appliedPromo ? appliedPromo.label : null,
    promoDiscountCents,
    taxRate: config.taxRate,
    taxCents,
    totalCents,
    currency: config.currency,
  };

  breakdown.pricingHash = computePricingHash(breakdown);
  return breakdown;
}

module.exports = {
  detectClientPriceTampering,
  calculateAuthoritativeFare,
};
