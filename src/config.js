import fs from 'node:fs';
import path from 'node:path';

function loadDotEnv(envPath = '.env') {
  try {
    if (!fs.existsSync(envPath)) return;
    const content = fs.readFileSync(envPath, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const idx = line.indexOf('=');
      if (idx === -1) continue;
      const key = line.slice(0, idx).trim();
      const val = line.slice(idx + 1).trim().replace(/^['"]|['"]$/g, '');
      if (process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  } catch {
    // Ignore missing .env
  }
}

loadDotEnv(path.resolve(process.cwd(), '.env'));

function parseBoolean(val, fallback = false) {
  if (val === undefined || val === '') return fallback;
  return ['true', '1', 'yes', 'on'].includes(String(val).toLowerCase());
}

function parseNumberList(val, fallback) {
  if (!val) return fallback;
  const nums = String(val)
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
  return nums.length ? nums : fallback;
}

export function loadConfig(overrides = {}) {
  const cfg = {
    port: Number(process.env.PORT || 3000),
    host: process.env.HOST || '0.0.0.0',
    nodeEnv: process.env.NODE_ENV || 'development',
    dbPath: process.env.DB_PATH || './data/tomato-live.db',
    jwtSecret: process.env.JWT_SECRET || 'tomato_live_dev_jwt_secret_change_in_production_2026',
    paymentWebhookSecret: process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
    paymentWebhookMaxSkewSeconds: Number(process.env.PAYMENT_WEBHOOK_MAX_SKEW_SECONDS || 300),
    enableEvalHooks: parseBoolean(process.env.ENABLE_EVAL_HOOKS, true),

    riderOfflineAfterSeconds: Number(process.env.RIDER_OFFLINE_AFTER_SECONDS || 60),
    offerTimeoutSeconds: Number(process.env.OFFER_TIMEOUT_SECONDS || 30),
    dispatchPollIntervalMs: Number(process.env.DISPATCH_POLL_INTERVAL_MS || 150),
    dispatchRadiiKm: parseNumberList(process.env.DISPATCH_RADII_KM, [2, 5, 10, 25]),
    dispatchBatchMaxPickupKm: Number(process.env.DISPATCH_BATCH_MAX_PICKUP_KM || 1.2),
    dispatchBatchMaxDropoffKm: Number(process.env.DISPATCH_BATCH_MAX_DROPOFF_KM || 1.8),
    defaultCityLat: Number(process.env.DEFAULT_CITY_LAT || 12.9716),
    defaultCityLng: Number(process.env.DEFAULT_CITY_LNG || 77.5946),

    rateLimitEnabled: parseBoolean(process.env.RATE_LIMIT_ENABLED, true),
    rateLimitWindowMs: Number(process.env.RATE_LIMIT_WINDOW_MS || 60000),
    rateLimitGeneralMax: Number(process.env.RATE_LIMIT_GENERAL_MAX || 1200),
    rateLimitLocationMax: Number(process.env.RATE_LIMIT_LOCATION_MAX || 6000),
    rateLimitSupportMax: Number(process.env.RATE_LIMIT_SUPPORT_MAX || 60),
    locationHistoryRetentionHours: Number(process.env.LOCATION_HISTORY_RETENTION_HOURS || 24),

    adminEmail: process.env.ADMIN_EMAIL || '',
    adminPassword: process.env.ADMIN_PASSWORD || '',
    adminName: process.env.ADMIN_NAME || 'Ops Commander',
    ...overrides,
  };

  return cfg;
}
