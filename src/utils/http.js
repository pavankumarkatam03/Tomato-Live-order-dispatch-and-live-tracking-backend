import crypto from 'node:crypto';
import { Errors } from './errors.js';

export function readRawBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;

    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Errors.badRequest('PAYLOAD_TOO_LARGE', 'Request body exceeds maximum allowed size'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      resolve(Buffer.concat(chunks));
    });

    req.on('error', (err) => {
      reject(err);
    });
  });
}

export function parseJsonBody(rawBuffer) {
  if (!rawBuffer || rawBuffer.length === 0) return {};
  const text = rawBuffer.toString('utf8').trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw Errors.badRequest('INVALID_JSON', 'Request body must be valid JSON');
  }
}

export function sendJson(res, status, data, extraHeaders = {}) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(payload);
}

export function createRequestId() {
  return `req_${crypto.randomBytes(8).toString('hex')}`;
}

export function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, Idempotency-Key, X-Signature, X-Request-Id',
  );
  res.setHeader(
    'Access-Control-Expose-Headers',
    'X-Request-Id, Idempotency-Replayed, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, Retry-After',
  );
}

export class Router {
  constructor() {
    this.routes = [];
  }

  add(method, pattern, handler, options = {}) {
    const paramNames = [];
    const regexStr = pattern
      .split('/')
      .map((seg) => {
        if (seg.startsWith(':')) {
          paramNames.push(seg.slice(1));
          return '([^/]+)';
        }
        return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      })
      .join('/');

    this.routes.push({
      method: method.toUpperCase(),
      pattern,
      regex: new RegExp(`^${regexStr}$`),
      paramNames,
      handler,
      options,
    });
  }

  get(pattern, handler, options) {
    this.add('GET', pattern, handler, options);
  }
  post(pattern, handler, options) {
    this.add('POST', pattern, handler, options);
  }
  put(pattern, handler, options) {
    this.add('PUT', pattern, handler, options);
  }
  delete(pattern, handler, options) {
    this.add('DELETE', pattern, handler, options);
  }

  match(method, pathname) {
    const upper = method.toUpperCase();
    for (const route of this.routes) {
      if (route.method !== upper) continue;
      const m = pathname.match(route.regex);
      if (!m) continue;
      const params = {};
      route.paramNames.forEach((name, idx) => {
        params[name] = decodeURIComponent(m[idx + 1]);
      });
      return { route, params };
    }
    return null;
  }
}
