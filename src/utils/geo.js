const EARTH_RADIUS_KM = 6371;
const BASE32 = '0123456789bcdefghjkmnpqrstuvwxyz';

export function haversineKm(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

export function bearingDegrees(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const toDeg = (rad) => (rad * 180) / Math.PI;
  const y = Math.sin(toRad(lng2 - lng1)) * Math.cos(toRad(lat2));
  const x =
    Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
    Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(toRad(lng2 - lng1));
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

export function angleDiffDegrees(a, b) {
  const diff = Math.abs(a - b) % 360;
  return diff > 180 ? 360 - diff : diff;
}

export function encodeGeohash(lat, lng, precision = 6) {
  let latMin = -90;
  let latMax = 90;
  let lngMin = -180;
  let lngMax = 180;
  let evenBit = true;
  let bit = 0;
  let ch = 0;
  let hash = '';

  while (hash.length < precision) {
    if (evenBit) {
      const mid = (lngMin + lngMax) / 2;
      if (lng >= mid) {
        ch |= 1 << (4 - bit);
        lngMin = mid;
      } else {
        lngMax = mid;
      }
    } else {
      const mid = (latMin + latMax) / 2;
      if (lat >= mid) {
        ch |= 1 << (4 - bit);
        latMin = mid;
      } else {
        latMax = mid;
      }
    }
    evenBit = !evenBit;
    if (bit < 4) {
      bit += 1;
    } else {
      hash += BASE32[ch];
      bit = 0;
      ch = 0;
    }
  }
  return hash;
}

// Fast approximate spatial grid cell key (~1.1 km x 1.1 km per cell at equator)
export function gridCellKey(lat, lng, cellSizeDeg = 0.01) {
  const latIdx = Math.floor(lat / cellSizeDeg);
  const lngIdx = Math.floor(lng / cellSizeDeg);
  return `${latIdx}:${lngIdx}`;
}

export function gridCellKeysInRadius(lat, lng, radiusKm, cellSizeDeg = 0.01) {
  const kmPerDegLat = 111.32;
  const kmPerDegLng = Math.max(11.1, Math.cos((lat * Math.PI) / 180) * kmPerDegLat);
  const dLatCells = Math.ceil(radiusKm / kmPerDegLat / cellSizeDeg);
  const dLngCells = Math.ceil(radiusKm / kmPerDegLng / cellSizeDeg);
  const centerLat = Math.floor(lat / cellSizeDeg);
  const centerLng = Math.floor(lng / cellSizeDeg);
  const keys = [];
  for (let dy = -dLatCells; dy <= dLatCells; dy += 1) {
    for (let dx = -dLngCells; dx <= dLngCells; dx += 1) {
      keys.push(`${centerLat + dy}:${centerLng + dx}`);
    }
  }
  return keys;
}

/**
 * Estimates delivery ETA in seconds from current rider position & order status.
 * Uses 1.35x road-winding factor, dynamic rider speed (clamped realistic city band),
 * and surge-adjusted traffic slowdown.
 */
export function estimateEtaSeconds({
  status,
  riderLat,
  riderLng,
  pickupLat,
  pickupLng,
  dropoffLat,
  dropoffLng,
  speedMps = 0,
  surgeMultiplier = 1.0,
}) {
  if (status === 'DELIVERED' || status === 'CANCELLED') return 0;

  const roadFactor = 1.35;
  const baseSpeedKmh = speedMps > 2 ? Math.min(42, Math.max(14, speedMps * 3.6)) : 24;
  // Higher surge implies heavier urban traffic slightly reducing effective speed
  const trafficFactor = 1 + Math.max(0, surgeMultiplier - 1) * 0.25;
  const effectiveSpeedKms = (baseSpeedKmh / trafficFactor) / 3600;

  const pickupToDropoffKm = haversineKm(pickupLat, pickupLng, dropoffLat, dropoffLng) * roadFactor;

  if (status === 'PICKED_UP') {
    if (Number.isFinite(riderLat) && Number.isFinite(riderLng)) {
      const remKm = haversineKm(riderLat, riderLng, dropoffLat, dropoffLng) * roadFactor;
      return Math.max(30, Math.round(remKm / effectiveSpeedKms + 45));
    }
    return Math.max(60, Math.round(pickupToDropoffKm / effectiveSpeedKms + 60));
  }

  if (Number.isFinite(riderLat) && Number.isFinite(riderLng)) {
    const toPickupKm = haversineKm(riderLat, riderLng, pickupLat, pickupLng) * roadFactor;
    const pickupBufferSec = status === 'READY' ? 90 : status === 'ACCEPTED' ? 360 : 540;
    return Math.max(
      90,
      Math.round((toPickupKm + pickupToDropoffKm) / effectiveSpeedKms + pickupBufferSec),
    );
  }

  const prepBufferSec = status === 'READY' ? 240 : status === 'ACCEPTED' ? 480 : 660;
  return Math.max(180, Math.round(pickupToDropoffKm / effectiveSpeedKms + prepBufferSec));
}
