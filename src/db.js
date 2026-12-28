'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { hashPassword } = require('./security');

const SEED_ROUTES = [
  { code: 'K101', name: 'IIT - Kanpur Central (demo)', origin: 'IIT Kanpur', destination: 'Kanpur Central', distance_km: 16, base_fare_cents: 3500, frequency_min: 15, active_buses: 4 },
  { code: 'K102', name: 'Jajmau - Bithoor (demo)', origin: 'Jajmau', destination: 'Bithoor', distance_km: 28, base_fare_cents: 5000, frequency_min: 15, active_buses: 4 },
  { code: 'K103', name: 'Barra - Kanpur Central (demo)', origin: 'Barra', destination: 'Kanpur Central', distance_km: 9, base_fare_cents: 2500, frequency_min: 15, active_buses: 4 },
  {
    code: 'R101',
    name: 'Airport Express',
    origin: 'Central Station',
    destination: 'International Airport T2',
    distance_km: 24.5,
    base_fare_cents: 18000, // ₹180
    frequency_min: 12,
    active_buses: 14,
  },
  {
    code: 'R204',
    name: 'University Metro Loop',
    origin: 'North Campus Gate',
    destination: 'Civic Library Hub',
    distance_km: 11.2,
    base_fare_cents: 4500, // ₹45
    frequency_min: 8,
    active_buses: 18,
  },
  {
    code: 'R310',
    name: 'Tech Park Shuttle',
    origin: 'Union Plaza',
    destination: 'IT Corridor East',
    distance_km: 16.8,
    base_fare_cents: 8500, // ₹85
    frequency_min: 10,
    active_buses: 12,
  },
  {
    code: 'R415',
    name: 'Harbor Crosstown',
    origin: 'Westside Market',
    destination: 'Bayfront Ferry Pier',
    distance_km: 14.0,
    base_fare_cents: 6500, // ₹65
    frequency_min: 15,
    active_buses: 9,
  },
  {
    code: 'R520',
    name: 'Hospital & Midtown Line',
    origin: 'Oakridge Terminal',
    destination: 'General Medical Center',
    distance_km: 9.4,
    base_fare_cents: 3500, // ₹35
    frequency_min: 10,
    active_buses: 11,
  },
  {
    code: 'R900',
    name: 'Central Nightline',
    origin: 'Downtown Transit Mall',
    destination: 'South Rail Depot',
    distance_km: 18.6,
    base_fare_cents: 11000, // ₹110
    frequency_min: 20,
    active_buses: 6,
  },
];

function createDatabase(dbPath) {
  if (dbPath !== ':memory:') {
    const dir = path.dirname(dbPath);
    fs.mkdirSync(dir, { recursive: true });
  }

  const db = new DatabaseSync(dbPath);

  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      full_name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'USER',
      discount_profile TEXT NOT NULL DEFAULT 'STANDARD',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS routes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      origin TEXT NOT NULL,
      destination TEXT NOT NULL,
      distance_km REAL NOT NULL,
      base_fare_cents INTEGER NOT NULL,
      frequency_min INTEGER NOT NULL,
      active_buses INTEGER NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS passes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pass_code TEXT NOT NULL UNIQUE,
      user_id INTEGER NOT NULL,
      route_id INTEGER NOT NULL,
      pass_type TEXT NOT NULL,
      passenger_name TEXT NOT NULL,
      id_last4 TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      payment_method TEXT NOT NULL,
      payment_ref TEXT NOT NULL,
      total_cents INTEGER NOT NULL,
      currency TEXT NOT NULL,
      price_breakdown_json TEXT NOT NULL,
      pricing_hash TEXT NOT NULL,
      token_version INTEGER NOT NULL DEFAULT 1,
      token_nonce TEXT NOT NULL,
      max_rides INTEGER,
      rides_used INTEGER NOT NULL DEFAULT 0,
      valid_from TEXT NOT NULL,
      valid_until TEXT NOT NULL,
      last_scanned_at TEXT,
      last_scanned_route TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id),
      FOREIGN KEY (route_id) REFERENCES routes(id)
    );

    CREATE INDEX IF NOT EXISTS idx_passes_user_id ON passes(user_id);
    CREATE INDEX IF NOT EXISTS idx_passes_status ON passes(status);
    CREATE INDEX IF NOT EXISTS idx_passes_pass_code ON passes(pass_code);

    CREATE TABLE IF NOT EXISTS idempotency_keys (
      user_id INTEGER NOT NULL,
      idempotency_key TEXT NOT NULL,
      pass_id INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (user_id, idempotency_key),
      FOREIGN KEY (user_id) REFERENCES users(id),
      FOREIGN KEY (pass_id) REFERENCES passes(id)
    );

    CREATE TABLE IF NOT EXISTS scan_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pass_id INTEGER,
      pass_code TEXT,
      conductor_id INTEGER,
      route_code TEXT,
      boarding_stop TEXT,
      result TEXT NOT NULL,
      reason TEXT NOT NULL,
      instance_id TEXT NOT NULL,
      scanned_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_type TEXT NOT NULL,
      severity TEXT NOT NULL DEFAULT 'INFO',
      actor_user_id INTEGER,
      actor_email TEXT,
      target_ref TEXT,
      details_json TEXT NOT NULL,
      instance_id TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_scan_scanned ON scan_logs(scanned_at DESC);
  `);

  // Seed routes idempotently and migrate legacy placeholder fares (< 1000 paise) to INR fares
  const insertRoute = db.prepare(`
    INSERT OR IGNORE INTO routes
      (code, name, origin, destination, distance_km, base_fare_cents, frequency_min, active_buses, is_active)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
  `);
  const migrateRouteFare = db.prepare(`
    UPDATE routes
    SET base_fare_cents = ?, destination = ?
    WHERE code = ? AND base_fare_cents < 1000
  `);
  for (const r of SEED_ROUTES) {
    insertRoute.run(
      r.code,
      r.name,
      r.origin,
      r.destination,
      r.distance_km,
      r.base_fare_cents,
      r.frequency_min,
      r.active_buses
    );
    migrateRouteFare.run(r.base_fare_cents, r.destination, r.code);
  }

  // Seed demo accounts idempotently
  const now = new Date().toISOString();
  const insertUser = db.prepare(`
    INSERT OR IGNORE INTO users
      (full_name, email, password_hash, role, discount_profile, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  insertUser.run(
    'Alice Rivera',
    'alice@cloudpass.io',
    hashPassword('Pass1234!'),
    'USER',
    'STUDENT',
    now
  );
  insertUser.run(
    'Marcus Vance',
    'conductor@cloudpass.io',
    hashPassword('Admin1234!'),
    'ADMIN',
    'STANDARD',
    now
  );

  function withTransaction(fn) {
    db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      db.exec('COMMIT;');
      return result;
    } catch (err) {
      try {
        db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback errors if connection already closed
      }
      throw err;
    }
  }

  return { db, withTransaction };
}

module.exports = { createDatabase, SEED_ROUTES };
