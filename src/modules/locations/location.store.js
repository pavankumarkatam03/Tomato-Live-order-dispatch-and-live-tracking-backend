import {
  encodeGeohash,
  gridCellKey,
  gridCellKeysInRadius,
  haversineKm,
} from '../../utils/geo.js';
import { logger } from '../../utils/logger.js';

/**
 * High-frequency geospatial rider location store.
 *
 * Design:
 * - Writes hit an in-memory spatial grid index in O(1) time (never blocking HTTP pings on disk).
 * - Batched background flush persists latest rider snapshots + sampled history to SQLite every 1.5s.
 * - Background sweeper marks riders silent for > offlineAfterSeconds (default 60s) as OFFLINE.
 * - Nearest-rider queries inspect only covering grid cells (~1.1km cells) and refine via Haversine.
 * - Mirrors Redis GEOADD / GEORADIUS semantics so swapping to Redis GEO in a multi-node cluster
 *   only requires replacing this module adapter.
 */
export function createLocationStore({ db, config, hub }) {
  const cellSizeDeg = 0.01;
  /** @type {Map<string, {riderId:string, lat:number, lng:number, geohash:string, cellKey:string, heading:number|null, speedMps:number, lastPingAt:number, status:string}>} */
  const riders = new Map();
  /** @type {Map<string, Set<string>>} */
  const grid = new Map();
  /** @type {Set<string>} */
  const dirtyRiders = new Set();
  /** @type {Array<{riderId:string, lat:number, lng:number, heading:number|null, speedMps:number, recordedAt:number}>} */
  const historyQueue = [];

  const offlineAfterMs = config.riderOfflineAfterSeconds * 1000;
  const historyRetentionMs = (config.locationHistoryRetentionHours || 24) * 3600 * 1000;
  let flushTimer = null;
  let sweepTimer = null;
  let onLocationUpdate = null;

  function setLocationUpdateHook(fn) {
    onLocationUpdate = fn;
  }

  function addToCell(cellKey, riderId) {
    let set = grid.get(cellKey);
    if (!set) {
      set = new Set();
      grid.set(cellKey, set);
    }
    set.add(riderId);
  }

  function removeFromCell(cellKey, riderId) {
    const set = grid.get(cellKey);
    if (!set) return;
    set.delete(riderId);
    if (set.size === 0) grid.delete(cellKey);
  }

  function hydrateFromDb() {
    const rows = db
      .prepare('SELECT id, lat, lng, heading, speed_mps, last_ping_at, status FROM riders WHERE lat IS NOT NULL AND lng IS NOT NULL')
      .all();
    const now = Date.now();
    for (const row of rows) {
      const cellKey = gridCellKey(row.lat, row.lng, cellSizeDeg);
      const isFresh = row.last_ping_at && now - row.last_ping_at <= offlineAfterMs;
      const status = isFresh ? 'ONLINE' : 'OFFLINE';
      riders.set(row.id, {
        riderId: row.id,
        lat: row.lat,
        lng: row.lng,
        geohash: encodeGeohash(row.lat, row.lng, 6),
        cellKey,
        heading: row.heading ?? 0,
        speedMps: row.speed_mps ?? 0,
        lastPingAt: row.last_ping_at ?? 0,
        status,
      });
      if (status === 'ONLINE') {
        addToCell(cellKey, row.id);
      } else if (row.status === 'ONLINE') {
        db.prepare("UPDATE riders SET status = 'OFFLINE', updated_at = ? WHERE id = ?").run(now, row.id);
      }
    }
  }

  function seedOnline({ riderId, lat, lng, heading = 0, speedMps = 0, timestamp = Date.now() }) {
    const prev = riders.get(riderId);
    const cellKey = gridCellKey(lat, lng, cellSizeDeg);
    if (prev && prev.cellKey !== cellKey) {
      removeFromCell(prev.cellKey, riderId);
    }
    const entry = {
      riderId,
      lat,
      lng,
      geohash: encodeGeohash(lat, lng, 6),
      cellKey,
      heading,
      speedMps,
      lastPingAt: timestamp,
      status: 'ONLINE',
    };
    riders.set(riderId, entry);
    addToCell(cellKey, riderId);
    return entry;
  }

  function updateLocation({ riderId, lat, lng, heading = null, speedMps = 0, timestamp = Date.now() }) {
    const prev = riders.get(riderId);
    const cellKey = gridCellKey(lat, lng, cellSizeDeg);
    const geohash = encodeGeohash(lat, lng, 6);

    if (prev && prev.cellKey !== cellKey) {
      removeFromCell(prev.cellKey, riderId);
    }

    // Derive heading & speed from consecutive pings if omitted
    let resolvedHeading = heading;
    let resolvedSpeedMps = speedMps;
    if (prev && timestamp > prev.lastPingAt) {
      const dtSec = (timestamp - prev.lastPingAt) / 1000;
      if (dtSec > 0.2 && dtSec < 120) {
        const distMeters = haversineKm(prev.lat, prev.lng, lat, lng) * 1000;
        if (resolvedSpeedMps === 0 && distMeters > 1) {
          resolvedSpeedMps = Math.min(25, Math.round((distMeters / dtSec) * 10) / 10);
        }
        if (resolvedHeading === null && distMeters > 1) {
          const dLng = ((lng - prev.lng) * Math.PI) / 180;
          const y = Math.sin(dLng) * Math.cos((lat * Math.PI) / 180);
          const x =
            Math.cos((prev.lat * Math.PI) / 180) * Math.sin((lat * Math.PI) / 180) -
            Math.sin((prev.lat * Math.PI) / 180) *
              Math.cos((lat * Math.PI) / 180) *
              Math.cos(dLng);
          resolvedHeading = Math.round(((Math.atan2(y, x) * 180) / Math.PI + 360) % 360);
        }
      }
    }

    const cameOnline = !prev || prev.status !== 'ONLINE';
    const entry = {
      riderId,
      lat,
      lng,
      geohash,
      cellKey,
      heading: resolvedHeading ?? prev?.heading ?? 0,
      speedMps: resolvedSpeedMps ?? 0,
      lastPingAt: timestamp,
      status: 'ONLINE',
    };

    riders.set(riderId, entry);
    addToCell(cellKey, riderId);
    dirtyRiders.add(riderId);

    // Keep history buffer bounded (ring-style drop if huge spike)
    if (historyQueue.length < 25000) {
      historyQueue.push({
        riderId,
        lat,
        lng,
        heading: entry.heading,
        speedMps: entry.speedMps,
        recordedAt: timestamp,
      });
    }

    // Immediate DB status sync when transitioning OFFLINE -> ONLINE
    if (cameOnline) {
      db.prepare(
        "UPDATE riders SET status = 'ONLINE', lat = ?, lng = ?, heading = ?, speed_mps = ?, last_ping_at = ?, updated_at = ? WHERE id = ?",
      ).run(lat, lng, entry.heading, entry.speedMps, timestamp, Date.now(), riderId);
    }

    // Broadcast rider telemetry & update assigned orders' ETAs
    if (onLocationUpdate) {
      onLocationUpdate(entry);
    }
    hub?.publishOps('rider_location', {
      rider_id: riderId,
      lat,
      lng,
      heading: entry.heading,
      speed_mps: entry.speedMps,
      status: 'ONLINE',
      geohash,
      last_ping_at: timestamp,
    });

    return entry;
  }

  function getRiderLocation(riderId) {
    const entry = riders.get(riderId);
    if (!entry) return null;
    const isOnline = entry.status === 'ONLINE' && Date.now() - entry.lastPingAt <= offlineAfterMs;
    return {
      rider_id: entry.riderId,
      lat: entry.lat,
      lng: entry.lng,
      geohash: entry.geohash,
      heading: entry.heading,
      speed_mps: entry.speedMps,
      status: isOnline ? 'ONLINE' : 'OFFLINE',
      last_ping_at: entry.lastPingAt,
      seconds_since_ping: Math.max(0, Math.round((Date.now() - entry.lastPingAt) / 1000)),
    };
  }

  /**
   * Returns all ONLINE riders within radiusKm sorted by Haversine distance ascending.
   */
  function findNearbyOnlineRiders(lat, lng, radiusKm) {
    const now = Date.now();
    const cellKeys = gridCellKeysInRadius(lat, lng, radiusKm, cellSizeDeg);
    const seen = new Set();
    const results = [];

    for (const key of cellKeys) {
      const set = grid.get(key);
      if (!set) continue;
      for (const riderId of set) {
        if (seen.has(riderId)) continue;
        seen.add(riderId);
        const entry = riders.get(riderId);
        if (!entry || entry.status !== 'ONLINE') continue;
        if (now - entry.lastPingAt > offlineAfterMs) continue;
        const distanceKm = haversineKm(lat, lng, entry.lat, entry.lng);
        if (distanceKm <= radiusKm) {
          results.push({
            riderId: entry.riderId,
            lat: entry.lat,
            lng: entry.lng,
            heading: entry.heading,
            speedMps: entry.speedMps,
            geohash: entry.geohash,
            lastPingAt: entry.lastPingAt,
            distanceKm,
          });
        }
      }
    }

    results.sort((a, b) => a.distanceKm - b.distanceKm);
    return results;
  }

  function flushToDb() {
    if (dirtyRiders.size === 0 && historyQueue.length === 0) return;

    const now = Date.now();
    const toUpdate = Array.from(dirtyRiders);
    dirtyRiders.clear();
    const histBatch = historyQueue.splice(0, 1000);

    try {
      db.runInTransaction(() => {
        const updateStmt = db.prepare(
          `UPDATE riders
           SET lat = ?, lng = ?, heading = ?, speed_mps = ?, last_ping_at = ?, status = ?, updated_at = ?
           WHERE id = ?`,
        );
        for (const riderId of toUpdate) {
          const entry = riders.get(riderId);
          if (!entry) continue;
          const status = now - entry.lastPingAt <= offlineAfterMs ? 'ONLINE' : 'OFFLINE';
          updateStmt.run(
            entry.lat,
            entry.lng,
            entry.heading,
            entry.speedMps,
            entry.lastPingAt,
            status,
            now,
            riderId,
          );
        }

        if (histBatch.length > 0) {
          const histStmt = db.prepare(
            `INSERT INTO rider_location_history (rider_id, lat, lng, heading, speed_mps, recorded_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          );
          for (const h of histBatch) {
            histStmt.run(h.riderId, h.lat, h.lng, h.heading, h.speedMps, h.recordedAt);
          }
        }
      });
    } catch (err) {
      logger.error('Failed to flush rider locations', { error: err.message });
    }
  }

  /**
   * Sweep riders silent longer than offlineAfterSeconds and transition them OFFLINE.
   */
  function sweepOfflineRiders(now = Date.now()) {
    const wentOffline = [];
    for (const [riderId, entry] of riders.entries()) {
      if (entry.status === 'ONLINE' && now - entry.lastPingAt > offlineAfterMs) {
        entry.status = 'OFFLINE';
        removeFromCell(entry.cellKey, riderId);
        dirtyRiders.add(riderId);
        wentOffline.push(riderId);
      }
    }

    if (wentOffline.length > 0) {
      const updateStmt = db.prepare(
        "UPDATE riders SET status = 'OFFLINE', updated_at = ? WHERE id = ?",
      );
      db.runInTransaction(() => {
        for (const riderId of wentOffline) {
          updateStmt.run(now, riderId);
        }
      });

      for (const riderId of wentOffline) {
        hub?.publishOps('rider_offline', { rider_id: riderId, at: now });
      }
      logger.info('Swept silent riders offline', { count: wentOffline.length });
    }

    // Also mark any DB-online rider missing from memory (safety net)
    const cutoff = now - offlineAfterMs;
    const staleRows = db
      .prepare("SELECT id FROM riders WHERE status = 'ONLINE' AND (last_ping_at IS NULL OR last_ping_at < ?)")
      .all(cutoff);
    if (staleRows.length > 0) {
      const stmt = db.prepare("UPDATE riders SET status = 'OFFLINE', updated_at = ? WHERE id = ?");
      db.runInTransaction(() => {
        for (const r of staleRows) {
          stmt.run(now, r.id);
          const e = riders.get(r.id);
          if (e) {
            e.status = 'OFFLINE';
            removeFromCell(e.cellKey, r.id);
          }
        }
      });
    }

    // Prune stale location history to keep SQLite WAL compact under 50k+ orders/day
    const historyCutoff = now - historyRetentionMs;
    db.prepare('DELETE FROM rider_location_history WHERE recorded_at < ?').run(historyCutoff);

    return wentOffline.length + staleRows.length;
  }

  function start() {
    hydrateFromDb();
    flushTimer = setInterval(flushToDb, 1500);
    flushTimer.unref?.();
    sweepTimer = setInterval(() => sweepOfflineRiders(), 5000);
    sweepTimer.unref?.();
  }

  function stop() {
    if (flushTimer) clearInterval(flushTimer);
    if (sweepTimer) clearInterval(sweepTimer);
    flushToDb();
  }

  function getStats() {
    let onlineCount = 0;
    const now = Date.now();
    for (const entry of riders.values()) {
      if (entry.status === 'ONLINE' && now - entry.lastPingAt <= offlineAfterMs) {
        onlineCount += 1;
      }
    }
    return {
      tracked_riders: riders.size,
      online_riders: onlineCount,
      active_grid_cells: grid.size,
      pending_db_flush: dirtyRiders.size,
      pending_history_rows: historyQueue.length,
    };
  }

  return {
    start,
    stop,
    hydrateFromDb,
    seedOnline,
    updateLocation,
    getRiderLocation,
    findNearbyOnlineRiders,
    flushToDb,
    sweepOfflineRiders,
    getStats,
    setLocationUpdateHook,
  };
}
