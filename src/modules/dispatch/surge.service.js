import { encodeGeohash, gridCellKey } from '../../utils/geo.js';

/**
 * Surge-aware zone demand/supply calculator (Bonus feature).
 * Computes multiplier in [1.0, 1.8] based on active unassigned demand vs free online riders.
 */
export function createSurgeService({ db, locationStore }) {
  function getSurgeForLocation(lat, lng, radiusKm = 3.5) {
    const nearbyOnline = locationStore ? locationStore.findNearbyOnlineRiders(lat, lng, radiusKm) : [];
    const freeRiderIds = new Set();
    let busyCapacitySlots = 0;

    if (nearbyOnline.length > 0) {
      const ids = nearbyOnline.map((r) => r.riderId);
      const placeholders = ids.map(() => '?').join(',');
      const rows = db
        .prepare(`SELECT id, capacity, active_orders FROM riders WHERE id IN (${placeholders})`)
        .all(...ids);
      for (const r of rows) {
        if (r.active_orders < r.capacity) {
          freeRiderIds.add(r.id);
          busyCapacitySlots += r.capacity - r.active_orders;
        }
      }
    }

    const latDelta = radiusKm / 111.32;
    const lngDelta = radiusKm / Math.max(11.1, Math.cos((lat * Math.PI) / 180) * 111.32);

    const demandRow = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM orders
         WHERE status IN ('READY', 'ACCEPTED')
           AND assigned_rider_id IS NULL
           AND pickup_lat BETWEEN ? AND ?
           AND pickup_lng BETWEEN ? AND ?`,
      )
      .get(lat - latDelta, lat + latDelta, lng - lngDelta, lng + lngDelta);

    const demand = demandRow?.cnt ?? 0;
    const supply = Math.max(0, freeRiderIds.size);
    const ratio = supply === 0 ? (demand > 0 ? 2.5 : 0) : demand / supply;

    let multiplier = 1.0;
    let level = 'NORMAL';
    if (ratio >= 2.0) {
      multiplier = 1.8;
      level = 'HIGH';
    } else if (ratio >= 1.4) {
      multiplier = 1.5;
      level = 'ELEVATED';
    } else if (ratio >= 0.9) {
      multiplier = 1.25;
      level = 'MODERATE';
    }

    return {
      zone: encodeGeohash(lat, lng, 5),
      cell: gridCellKey(lat, lng, 0.025),
      multiplier,
      level,
      demand_orders: demand,
      free_riders: supply,
      available_slots: busyCapacitySlots,
      ratio: Math.round(ratio * 100) / 100,
    };
  }

  function getActiveSurgeZones(defaultLat, defaultLng) {
    // Sample restaurants + city quadrants to render live heatmap overlays
    const restaurants = db.prepare('SELECT id, lat, lng FROM restaurants LIMIT 24').all();
    const seen = new Map();

    const points =
      restaurants.length > 0
        ? restaurants.map((r) => ({ lat: r.lat, lng: r.lng }))
        : [{ lat: defaultLat, lng: defaultLng }];

    for (const pt of points) {
      const surge = getSurgeForLocation(pt.lat, pt.lng, 3.0);
      if (!seen.has(surge.cell) || seen.get(surge.cell).multiplier < surge.multiplier) {
        seen.set(surge.cell, { ...surge, lat: pt.lat, lng: pt.lng });
      }
    }
    return Array.from(seen.values());
  }

  return {
    getSurgeForLocation,
    getActiveSurgeZones,
  };
}
