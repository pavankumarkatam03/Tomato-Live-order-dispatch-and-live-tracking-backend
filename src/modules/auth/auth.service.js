import crypto from 'node:crypto';
import { Errors } from '../../utils/errors.js';
import { signJwt, verifyJwt, hashPassword, verifyPassword } from '../../utils/jwt.js';
import { validateIntegerInRange, validateLatLng, requireNonEmptyString } from '../../utils/validate.js';

const RIDER_NAMES = [
  'Aarav S.', 'Vikram R.', 'Karthik M.', 'Rohan K.', 'Deepak P.',
  'Suresh N.', 'Arjun B.', 'Pranav D.', 'Siddharth G.', 'Rahul T.',
  'Nikhil V.', 'Harish J.', 'Manoj L.', 'Ananya C.', 'Priya K.',
];

const RESTAURANT_NAMES = [
  'Spice Route Kitchen', 'Biryani Craft', 'Indiranagar Bowl Co.',
  'Truffle & Tandoor', 'Crust & Flame Pizza', 'Koramangala Wok',
  'Dosa Republic', 'Nizam Darbar', 'Urban Chaat House', 'Malabar Coast',
];

function shortId(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

export function createAuthService({ db, config, locationStore }) {
  function extractToken(req, url) {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      return authHeader.slice(7).trim();
    }
    // Support SSE / WebSocket token passed via query param
    const queryToken = url?.searchParams?.get('token');
    if (queryToken) return queryToken.trim();
    return null;
  }

  function authenticate(req, url, { required = true } = {}) {
    const token = extractToken(req, url);
    if (!token) {
      if (required) throw Errors.unauthorized('Missing Bearer JWT token');
      return null;
    }
    const payload = verifyJwt(token, config.jwtSecret);
    if (!payload || !payload.sub || !payload.role) {
      if (required) throw Errors.unauthorized('Invalid or expired JWT token', 'INVALID_TOKEN');
      return null;
    }
    return {
      userId: payload.sub,
      role: payload.role,
      name: payload.name || payload.role,
      riderId: payload.rider_id || null,
      restaurantId: payload.restaurant_id || null,
    };
  }

  function requireRole(actor, allowedRoles) {
    if (!actor) throw Errors.unauthorized();
    if (!allowedRoles.includes(actor.role)) {
      throw Errors.forbidden(
        `Role '${actor.role}' is not allowed. Required: ${allowedRoles.join(', ')}`,
      );
    }
  }

  function registerUser(body) {
    const role = requireNonEmptyString(body.role || 'customer', 'role', 20).toLowerCase();
    if (!['customer', 'restaurant', 'rider', 'admin'].includes(role)) {
      throw Errors.badRequest('VALIDATION_ERROR', 'role must be customer, restaurant, rider, or admin');
    }
    if (role === 'admin') {
      throw Errors.forbidden(
        'Self-registration as admin is not permitted. Provision admins via ADMIN_EMAIL/ADMIN_PASSWORD.',
        'ADMIN_SELF_REGISTER_FORBIDDEN',
      );
    }
    const name = requireNonEmptyString(body.name || `${role} user`, 'name', 100);
    const email = body.email ? requireNonEmptyString(body.email, 'email', 160).toLowerCase() : null;
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw Errors.badRequest('VALIDATION_ERROR', 'email must be a valid email address', { field: 'email' });
    }
    const password = body.password !== undefined && body.password !== null ? String(body.password) : null;
    if (email && (!password || password.length < 8)) {
      throw Errors.badRequest(
        'VALIDATION_ERROR',
        'password must be at least 8 characters when registering with email',
        { field: 'password' },
      );
    }
    const passwordHash = password ? hashPassword(password) : null;
    const now = Date.now();
    const userId = shortId(role.slice(0, 4));

    if (email) {
      const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
      if (existing) {
        throw Errors.conflict('EMAIL_EXISTS', 'An account with this email already exists');
      }
    }

    let riderId = null;
    let restaurantId = null;

    db.runInTransaction(() => {
      db.prepare(
        'INSERT INTO users (id, role, name, email, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(userId, role, name, email, passwordHash, now);

      if (role === 'rider') {
        riderId = shortId('rid');
        const capacity = validateIntegerInRange(body.capacity, 'capacity', 1, 5, 2);
        db.prepare(
          `INSERT INTO riders (id, user_id, name, vehicle_type, capacity, active_orders, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 0, 'OFFLINE', ?, ?)`,
        ).run(riderId, userId, name, body.vehicle_type || 'motorbike', capacity, now, now);
      }

      if (role === 'restaurant') {
        restaurantId = shortId('rst');
        const lat = body.lat ?? config.defaultCityLat;
        const lng = body.lng ?? config.defaultCityLng;
        validateLatLng(lat, lng, 'restaurant');
        db.prepare(
          `INSERT INTO restaurants (id, owner_user_id, name, cuisine, lat, lng, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(restaurantId, userId, body.restaurant_name || name, body.cuisine || 'Indian & Fusion', lat, lng, now);
      }
    });

    const token = signJwt(
      {
        sub: userId,
        role,
        name,
        ...(riderId ? { rider_id: riderId } : {}),
        ...(restaurantId ? { restaurant_id: restaurantId } : {}),
      },
      config.jwtSecret,
    );

    return {
      user: { id: userId, role, name, email, rider_id: riderId, restaurant_id: restaurantId },
      token,
    };
  }

  function login(body) {
    const email = requireNonEmptyString(body.email, 'email', 160).toLowerCase();
    const password = requireNonEmptyString(body.password, 'password', 200);
    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (!user || !verifyPassword(password, user.password_hash)) {
      throw Errors.unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
    }

    const rider =
      user.role === 'rider' ? db.prepare('SELECT id FROM riders WHERE user_id = ?').get(user.id) : null;
    const restaurant =
      user.role === 'restaurant'
        ? db.prepare('SELECT id FROM restaurants WHERE owner_user_id = ?').get(user.id)
        : null;

    const token = signJwt(
      {
        sub: user.id,
        role: user.role,
        name: user.name,
        ...(rider ? { rider_id: rider.id } : {}),
        ...(restaurant ? { restaurant_id: restaurant.id } : {}),
      },
      config.jwtSecret,
    );

    return {
      user: {
        id: user.id,
        role: user.role,
        name: user.name,
        email: user.email,
        rider_id: rider?.id || null,
        restaurant_id: restaurant?.id || null,
      },
      token,
    };
  }

  /**
   * Evaluation test hook:
   * POST /api/eval/actors
   * Body: {"riders": n, "restaurants": n, "customers": n, "near": {"lat", "lng"}, "rider_capacity": 2}
   * Response: {"riders": [{"id", "token", "capacity"}], "restaurants": [{"id", "token"}], "customers": [{"id", "token"}]}
   */
  function createEvalActors(body) {
    const riderCount = validateIntegerInRange(body.riders ?? 0, 'riders', 0, 500, 0);
    const restCount = validateIntegerInRange(body.restaurants ?? 0, 'restaurants', 0, 100, 0);
    const custCount = validateIntegerInRange(body.customers ?? 0, 'customers', 0, 500, 0);
    const riderCapacity = validateIntegerInRange(body.rider_capacity ?? 2, 'rider_capacity', 1, 5, 2);

    const nearLat = body.near?.lat ?? config.defaultCityLat;
    const nearLng = body.near?.lng ?? config.defaultCityLng;
    validateLatLng(nearLat, nearLng, 'near');

    const now = Date.now();
    const riders = [];
    const restaurants = [];
    const customers = [];
    const seededLocations = [];

    db.runInTransaction(() => {
      const insertUser = db.prepare(
        'INSERT INTO users (id, role, name, email, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      );
      const insertRider = db.prepare(
        `INSERT INTO riders (id, user_id, name, vehicle_type, capacity, active_orders, status, lat, lng, heading, speed_mps, last_ping_at, created_at, updated_at)
         VALUES (?, ?, ?, 'motorbike', ?, 0, 'ONLINE', ?, ?, ?, 0, ?, ?, ?)`,
      );
      const insertRestaurant = db.prepare(
        `INSERT INTO restaurants (id, owner_user_id, name, cuisine, lat, lng, avg_prep_seconds, is_open, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 480, 1, ?)`,
      );

      for (let i = 0; i < riderCount; i += 1) {
        const userId = shortId('u_r');
        const riderId = shortId('rid');
        const name = `${RIDER_NAMES[i % RIDER_NAMES.length]} #${i + 1}`;
        // Tight organic spread near the requested coordinate
        const angle = (i * 2.39996) % (Math.PI * 2);
        const radiusDeg = 0.002 + Math.sqrt((i + 1) / Math.max(1, riderCount)) * 0.018;
        const lat = nearLat + Math.sin(angle) * radiusDeg;
        const lng = nearLng + Math.cos(angle) * radiusDeg;
        const heading = Math.round(((angle * 180) / Math.PI + 360) % 360);

        insertUser.run(userId, 'rider', name, null, null, now);
        insertRider.run(riderId, userId, name, riderCapacity, lat, lng, heading, now, now, now);

        const token = signJwt(
          { sub: userId, role: 'rider', name, rider_id: riderId },
          config.jwtSecret,
        );
        riders.push({ id: riderId, token, capacity: riderCapacity });
        seededLocations.push({ riderId, lat, lng, heading, speedMps: 0, timestamp: now });
      }

      for (let i = 0; i < restCount; i += 1) {
        const userId = shortId('u_rst');
        const restaurantId = shortId('rst');
        const name = `${RESTAURANT_NAMES[i % RESTAURANT_NAMES.length]} ${i >= RESTAURANT_NAMES.length ? i + 1 : ''}`.trim();
        const angle = (i * 1.9 + 0.5) % (Math.PI * 2);
        const radiusDeg = i === 0 ? 0.0005 : 0.004 + ((i % 7) * 0.0025);
        const lat = nearLat + Math.sin(angle) * radiusDeg;
        const lng = nearLng + Math.cos(angle) * radiusDeg;

        insertUser.run(userId, 'restaurant', name, null, null, now);
        insertRestaurant.run(restaurantId, userId, name, 'Indian & Global', lat, lng, now);

        const token = signJwt(
          { sub: userId, role: 'restaurant', name, restaurant_id: restaurantId },
          config.jwtSecret,
        );
        restaurants.push({ id: restaurantId, token });
      }

      for (let i = 0; i < custCount; i += 1) {
        const userId = shortId('cust');
        const name = `Customer ${i + 1}`;
        insertUser.run(userId, 'customer', name, null, null, now);
        const token = signJwt({ sub: userId, role: 'customer', name }, config.jwtSecret);
        customers.push({ id: userId, token });
      }
    });

    // Populate high-speed spatial index immediately (keeps rider ping path fast)
    if (locationStore) {
      for (const loc of seededLocations) {
        locationStore.seedOnline(loc);
      }
    }

    return { riders, restaurants, customers };
  }

  function ensureBootstrapAdmin() {
    if (!config.adminEmail || !config.adminPassword) return null;
    const email = config.adminEmail.trim().toLowerCase();
    const existing = db.prepare('SELECT id, role, email FROM users WHERE email = ?').get(email);
    if (existing) return existing;
    const userId = shortId('adm');
    const now = Date.now();
    db.prepare(
      'INSERT INTO users (id, role, name, email, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(userId, 'admin', config.adminName || 'Ops Commander', email, hashPassword(config.adminPassword), now);
    return { id: userId, role: 'admin', email };
  }

  function createDemoAdminToken() {
    return signJwt({ sub: 'admin_console', role: 'admin', name: 'Ops Commander' }, config.jwtSecret);
  }

  return {
    authenticate,
    requireRole,
    registerUser,
    login,
    createEvalActors,
    ensureBootstrapAdmin,
    createDemoAdminToken,
  };
}
