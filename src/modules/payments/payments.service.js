import crypto from 'node:crypto';
import { Errors } from '../../utils/errors.js';

/**
 * Payment webhook processor (M6).
 * - Verifies X-Signature header: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
 * - Uses constant-time comparison (crypto.timingSafeEqual)
 * - Rejects stale/replayed signatures outside maxSkewSeconds (default 300s)
 * - Processes webhook events idempotently using UNIQUE(event_id) in payment_events
 */
export function createPaymentsService({ db, config, hub, ordersService }) {
  function computeSignature(secret, timestamp, rawBodyBuffer) {
    const prefix = Buffer.from(`${timestamp}.`, 'utf8');
    const signedPayload = Buffer.concat([prefix, rawBodyBuffer]);
    return crypto.createHmac('sha256', secret).update(signedPayload).digest('hex');
  }

  function parseSignatureHeader(headerVal) {
    if (!headerVal || typeof headerVal !== 'string') return null;
    const parts = headerVal.split(',').map((p) => p.trim());
    let timestamp = null;
    const v1Signatures = [];

    for (const part of parts) {
      const idx = part.indexOf('=');
      if (idx === -1) continue;
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      if (k === 't' && /^\d+$/.test(v)) {
        timestamp = Number(v);
      } else if (k === 'v1' && /^[a-fA-F0-9]{64}$/.test(v)) {
        v1Signatures.push(v.toLowerCase());
      }
    }

    if (timestamp === null || v1Signatures.length === 0) return null;
    return { timestamp, v1Signatures };
  }

  function verifySignature(rawBodyBuffer, headerVal) {
    const parsed = parseSignatureHeader(headerVal);
    if (!parsed) {
      throw Errors.unauthorized(
        'Missing or malformed X-Signature header. Expected t=<unix>,v1=<hex>',
        'INVALID_SIGNATURE',
      );
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const skew = Math.abs(nowSec - parsed.timestamp);
    if (skew > config.paymentWebhookMaxSkewSeconds) {
      throw Errors.unauthorized(
        `Webhook signature timestamp expired (skew ${skew}s > ${config.paymentWebhookMaxSkewSeconds}s)`,
        'SIGNATURE_EXPIRED',
      );
    }

    const expectedHex = computeSignature(config.paymentWebhookSecret, parsed.timestamp, rawBodyBuffer);
    const expectedBuf = Buffer.from(expectedHex, 'hex');

    const matched = parsed.v1Signatures.some((sigHex) => {
      const sigBuf = Buffer.from(sigHex, 'hex');
      return sigBuf.length === expectedBuf.length && crypto.timingSafeEqual(sigBuf, expectedBuf);
    });

    if (!matched) {
      throw Errors.unauthorized('Webhook HMAC-SHA256 signature verification failed', 'INVALID_SIGNATURE');
    }

    return parsed.timestamp;
  }

  function handleWebhook({ rawBodyBuffer, signatureHeader, payload }) {
    const sigTimestamp = verifySignature(rawBodyBuffer, signatureHeader);

    const eventId = payload?.id;
    const eventType = payload?.type;
    const orderId = payload?.data?.order_id;
    const amount = payload?.data?.amount ?? 0;

    if (!eventId || typeof eventId !== 'string') {
      throw Errors.badRequest('VALIDATION_ERROR', 'Webhook payload requires string id');
    }
    if (!eventType || !['payment.succeeded', 'payment.failed'].includes(eventType)) {
      throw Errors.badRequest(
        'VALIDATION_ERROR',
        'Webhook payload type must be payment.succeeded or payment.failed',
      );
    }
    if (!orderId || typeof orderId !== 'string') {
      throw Errors.badRequest('VALIDATION_ERROR', 'Webhook payload requires data.order_id');
    }

    const now = Date.now();
    let duplicate = false;
    let updatedOrder = null;

    db.runInTransaction(() => {
      const already = db.prepare('SELECT id FROM payment_events WHERE event_id = ?').get(eventId);
      if (already) {
        duplicate = true;
        return;
      }

      const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
      if (!order) {
        throw Errors.notFound('Order', 'ORDER_NOT_FOUND');
      }

      const peId = `pe_${crypto.randomBytes(6).toString('hex')}`;
      db.prepare(
        `INSERT INTO payment_events (id, event_id, order_id, event_type, amount, signature_timestamp, payload_json, processed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        peId,
        eventId,
        orderId,
        eventType,
        Number(amount) || order.total,
        sigTimestamp,
        rawBodyBuffer.toString('utf8'),
        now,
      );

      if (eventType === 'payment.succeeded') {
        db.prepare(
          `UPDATE orders
           SET payment_status = 'SUCCEEDED', paid_at = COALESCE(paid_at, ?), updated_at = ?, version = version + 1
           WHERE id = ?`,
        ).run(now, now, orderId);

        ordersService.recordEvent({
          orderId,
          eventType: 'PAYMENT_SUCCEEDED',
          actorRole: 'payment_provider',
          metadata: { event_id: eventId, amount: Number(amount) || order.total },
        });
      } else if (eventType === 'payment.failed') {
        db.prepare(
          `UPDATE orders
           SET payment_status = CASE WHEN payment_status = 'SUCCEEDED' THEN 'SUCCEEDED' ELSE 'FAILED' END,
               updated_at = ?, version = version + 1
           WHERE id = ?`,
        ).run(now, orderId);

        ordersService.recordEvent({
          orderId,
          eventType: 'PAYMENT_FAILED',
          actorRole: 'payment_provider',
          metadata: { event_id: eventId, amount: Number(amount) || order.total },
        });
      }

      updatedOrder = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
    });

    if (duplicate) {
      return {
        received: true,
        duplicate: true,
        event_id: eventId,
        message: 'Event already processed idempotently',
      };
    }

    const serialized = ordersService.serializeOrder(updatedOrder);
    hub?.publishOrder(orderId, 'payment_updated', {
      order_id: orderId,
      payment_status: serialized.payment_status,
      event_id: eventId,
      order: serialized,
    });
    hub?.publishOps('order_updated', serialized);

    return {
      received: true,
      duplicate: false,
      event_id: eventId,
      order_id: orderId,
      payment_status: serialized.payment_status,
    };
  }

  function signDemoWebhook(payload) {
    const rawStr = JSON.stringify(payload);
    const timestamp = Math.floor(Date.now() / 1000);
    const sig = computeSignature(config.paymentWebhookSecret, timestamp, Buffer.from(rawStr, 'utf8'));
    return {
      raw: rawStr,
      header: `t=${timestamp},v1=${sig}`,
      timestamp,
      v1: sig,
    };
  }

  return {
    handleWebhook,
    verifySignature,
    computeSignature,
    signDemoWebhook,
  };
}
