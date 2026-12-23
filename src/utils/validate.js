import { Errors } from './errors.js';

export function isFiniteNumber(val) {
  return typeof val === 'number' && Number.isFinite(val);
}

export function validateLatLng(lat, lng, field = 'location') {
  if (!isFiniteNumber(lat) || lat < -90 || lat > 90) {
    throw Errors.badRequest('VALIDATION_ERROR', `Invalid ${field}.lat: must be between -90 and 90`, {
      field: `${field}.lat`,
    });
  }
  if (!isFiniteNumber(lng) || lng < -180 || lng > 180) {
    throw Errors.badRequest('VALIDATION_ERROR', `Invalid ${field}.lng: must be between -180 and 180`, {
      field: `${field}.lng`,
    });
  }
}

export function requireNonEmptyString(val, field, maxLen = 256) {
  if (typeof val !== 'string' || val.trim().length === 0) {
    throw Errors.badRequest('VALIDATION_ERROR', `${field} must be a non-empty string`, { field });
  }
  if (val.length > maxLen) {
    throw Errors.badRequest('VALIDATION_ERROR', `${field} must be at most ${maxLen} characters`, {
      field,
    });
  }
  return val.trim();
}

export function validateOptionalPositiveNumber(val, field, fallback = null) {
  if (val === undefined || val === null) return fallback;
  if (!isFiniteNumber(val) || val < 0) {
    throw Errors.badRequest('VALIDATION_ERROR', `${field} must be a non-negative number`, { field });
  }
  return val;
}

export function validateIntegerInRange(val, field, min, max, fallback = undefined) {
  if (val === undefined || val === null) {
    if (fallback !== undefined) return fallback;
    throw Errors.badRequest('VALIDATION_ERROR', `${field} is required`, { field });
  }
  if (!Number.isInteger(val) || val < min || val > max) {
    throw Errors.badRequest(
      'VALIDATION_ERROR',
      `${field} must be an integer between ${min} and ${max}`,
      { field },
    );
  }
  return val;
}
