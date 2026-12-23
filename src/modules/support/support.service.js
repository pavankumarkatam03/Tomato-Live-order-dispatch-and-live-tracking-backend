import crypto from 'node:crypto';
import { Errors } from '../../utils/errors.js';
import { haversineKm } from '../../utils/geo.js';

/**
 * Grounded AI Support Engine (M7).
 *
 * Every response executes explicit read-only tool calls against live database/location state
 * and builds answers strictly from those tool outputs — NEVER inventing an order status,
 * rider position, or ETA.
 */
export function createSupportService({ db, config, locationStore, ordersService }) {
  function runTools(orderId) {
    const toolCalls = [];

    // Tool 1: get_order_status
    const orderRow = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
    if (!orderRow) {
      toolCalls.push({
        tool: 'get_order_status',
        args: { order_id: orderId },
        output: { found: false, order_id: orderId },
      });
      return { found: false, toolCalls };
    }

    const restaurant = db.prepare('SELECT id, name, avg_prep_seconds FROM restaurants WHERE id = ?').get(orderRow.restaurant_id);
    const STAGE_FLOW = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED'];
    const stageIdx = STAGE_FLOW.indexOf(orderRow.status);
    const completedStages =
      orderRow.status === 'CANCELLED'
        ? [
            orderRow.placed_at ? 'PLACED' : null,
            orderRow.paid_at ? 'PAID' : null,
            orderRow.accepted_at ? 'ACCEPTED' : null,
            orderRow.ready_at ? 'READY' : null,
            'CANCELLED',
          ].filter(Boolean)
        : [
            orderRow.placed_at ? 'PLACED' : null,
            orderRow.paid_at ? 'PAID' : null,
            stageIdx >= 1 ? 'ACCEPTED' : null,
            stageIdx >= 2 ? 'READY' : null,
            orderRow.assigned_at ? 'RIDER_ASSIGNED' : null,
            stageIdx >= 3 ? 'PICKED_UP' : null,
            stageIdx >= 4 ? 'DELIVERED' : null,
          ].filter(Boolean);
    const nextStage =
      orderRow.status === 'CANCELLED' || orderRow.status === 'DELIVERED'
        ? null
        : orderRow.status === 'PLACED' && orderRow.payment_status !== 'SUCCEEDED'
          ? 'PAYMENT_CONFIRMATION'
          : STAGE_FLOW[Math.max(0, stageIdx) + 1] || null;

    const orderOut = {
      found: true,
      order_id: orderRow.id,
      status: orderRow.status,
      completed_stages: completedStages,
      current_stage: orderRow.status,
      next_stage: nextStage,
      total: Number(orderRow.total),
      restaurant_name: restaurant?.name || orderRow.restaurant_id,
      eta_seconds: orderRow.eta_seconds,
      promised_eta_seconds: orderRow.promised_eta_seconds,
      surge_multiplier: Number(orderRow.surge_multiplier),
      batch_id: orderRow.batch_id,
      placed_at: orderRow.placed_at,
      paid_at: orderRow.paid_at,
      accepted_at: orderRow.accepted_at,
      ready_at: orderRow.ready_at,
      assigned_at: orderRow.assigned_at,
      picked_up_at: orderRow.picked_up_at,
      delivered_at: orderRow.delivered_at,
      cancelled_at: orderRow.cancelled_at,
      cancel_reason: orderRow.cancel_reason,
    };
    toolCalls.push({ tool: 'get_order_status', args: { order_id: orderId }, output: orderOut });

    // Tool 2: get_payment_status
    const paymentEvents = db
      .prepare('SELECT event_id, event_type, amount, processed_at FROM payment_events WHERE order_id = ? ORDER BY processed_at DESC LIMIT 5')
      .all(orderId);
    const paymentOut = {
      payment_status: orderRow.payment_status,
      paid_at: orderRow.paid_at,
      events: paymentEvents,
    };
    toolCalls.push({ tool: 'get_payment_status', args: { order_id: orderId }, output: paymentOut });

    // Tool 3: get_rider_location
    let riderOut = { assigned: false };
    if (orderRow.assigned_rider_id) {
      const riderRow = db
        .prepare('SELECT id, name, status, active_orders, capacity, speed_mps, last_ping_at FROM riders WHERE id = ?')
        .get(orderRow.assigned_rider_id);
      const liveLoc = locationStore?.getRiderLocation(orderRow.assigned_rider_id);
      const targetLat = orderRow.status === 'PICKED_UP' ? orderRow.dropoff_lat : orderRow.pickup_lat;
      const targetLng = orderRow.status === 'PICKED_UP' ? orderRow.dropoff_lng : orderRow.pickup_lng;
      const distKm = liveLoc ? Math.round(haversineKm(liveLoc.lat, liveLoc.lng, targetLat, targetLng) * 100) / 100 : null;
      riderOut = {
        assigned: true,
        rider_id: orderRow.assigned_rider_id,
        rider_name: riderRow?.name || orderRow.assigned_rider_id,
        status: liveLoc?.status || riderRow?.status || 'UNKNOWN',
        lat: liveLoc?.lat ?? null,
        lng: liveLoc?.lng ?? null,
        speed_mps: liveLoc?.speed_mps ?? riderRow?.speed_mps ?? 0,
        seconds_since_ping: liveLoc?.seconds_since_ping ?? null,
        distance_to_next_stop_km: distKm,
        next_stop: orderRow.status === 'PICKED_UP' ? 'customer dropoff' : 'restaurant pickup',
        active_orders: riderRow?.active_orders ?? 1,
        capacity: riderRow?.capacity ?? 2,
      };
    }
    toolCalls.push({ tool: 'get_rider_location', args: { order_id: orderId }, output: riderOut });

    // Tool 4: get_dispatch_history
    const offers = db
      .prepare('SELECT id, rider_id, status, attempt_number, distance_km, is_batched, offered_at, expires_at, responded_at FROM dispatch_offers WHERE order_id = ? ORDER BY attempt_number ASC')
      .all(orderId);
    const dispatchJob = db
      .prepare('SELECT status, attempts, last_error, next_run_at FROM dispatch_jobs WHERE order_id = ?')
      .get(orderId);
    const dispatchOut = {
      total_offers: offers.length,
      expired_offers: offers.filter((o) => o.status === 'EXPIRED').length,
      rejected_offers: offers.filter((o) => o.status === 'REJECTED').length,
      pending_offers: offers.filter((o) => o.status === 'PENDING').length,
      queue_status: dispatchJob?.status || 'NONE',
      queue_attempts: dispatchJob?.attempts || 0,
      last_error: dispatchJob?.last_error || null,
      recent_offers: offers.slice(-5),
    };
    toolCalls.push({ tool: 'get_dispatch_history', args: { order_id: orderId }, output: dispatchOut });

    // Tool 5: classify_delay_reason
    const delay = classifyDelay({ orderRow, restaurant, riderOut, dispatchOut });
    toolCalls.push({ tool: 'classify_delay_reason', args: { order_id: orderId }, output: delay });

    return { found: true, orderRow, orderOut, paymentOut, riderOut, dispatchOut, delay, toolCalls };
  }

  function classifyDelay({ orderRow, restaurant, riderOut, dispatchOut }) {
    const now = Date.now();
    const ageSec = Math.round((now - orderRow.placed_at) / 1000);

    if (orderRow.status === 'DELIVERED') {
      const actualSec = Math.round(((orderRow.delivered_at || now) - orderRow.placed_at) / 1000);
      const late = actualSec > orderRow.promised_eta_seconds;
      return {
        category: late ? 'DELIVERED_LATE' : 'ON_TIME',
        severity: late ? 'LOW' : 'NONE',
        is_delayed: late,
        elapsed_seconds: actualSec,
        explanation: late
          ? `Delivered in ${Math.round(actualSec / 60)} min (promised ${Math.round(orderRow.promised_eta_seconds / 60)} min).`
          : `Delivered on time in ${Math.round(actualSec / 60)} min.`,
        confidence: 0.98,
      };
    }

    if (orderRow.status === 'CANCELLED') {
      return {
        category: 'CANCELLED',
        severity: 'NONE',
        is_delayed: false,
        elapsed_seconds: ageSec,
        explanation: `Order was cancelled${orderRow.cancel_reason ? `: ${orderRow.cancel_reason}` : ''}.`,
        confidence: 1.0,
      };
    }

    if (orderRow.payment_status !== 'SUCCEEDED') {
      return {
        category: 'PAYMENT_PENDING',
        severity: orderRow.payment_status === 'FAILED' ? 'HIGH' : 'MEDIUM',
        is_delayed: ageSec > 180,
        elapsed_seconds: ageSec,
        explanation:
          orderRow.payment_status === 'FAILED'
            ? 'Payment failed; the restaurant cannot accept the order until payment succeeds.'
            : 'Waiting for payment confirmation webhook before the restaurant can accept the order.',
        confidence: 0.99,
      };
    }

    if (orderRow.status === 'PLACED' && ageSec > 120) {
      return {
        category: 'RESTAURANT_ACCEPT_WAIT',
        severity: ageSec > 300 ? 'HIGH' : 'MEDIUM',
        is_delayed: true,
        elapsed_seconds: ageSec,
        explanation: `Payment succeeded, waiting ${Math.round(ageSec / 60)} min for ${restaurant?.name || 'restaurant'} to accept the order.`,
        confidence: 0.94,
      };
    }

    if (orderRow.status === 'ACCEPTED') {
      const prepSec = Math.round((now - (orderRow.accepted_at || orderRow.placed_at)) / 1000);
      const expectedPrep = restaurant?.avg_prep_seconds || 600;
      if (prepSec > expectedPrep) {
        return {
          category: 'PREP_DELAY',
          severity: prepSec > expectedPrep * 1.5 ? 'HIGH' : 'MEDIUM',
          is_delayed: true,
          elapsed_seconds: ageSec,
          explanation: `Kitchen prep has taken ${Math.round(prepSec / 60)} min, exceeding the typical ${Math.round(expectedPrep / 60)} min average.`,
          confidence: 0.92,
        };
      }
    }

    if (orderRow.status === 'READY' && !orderRow.assigned_rider_id) {
      const waitSec = Math.round((now - (orderRow.ready_at || orderRow.placed_at)) / 1000);
      if (dispatchOut.expired_offers > 0 || dispatchOut.rejected_offers > 0 || waitSec > 60) {
        return {
          category: 'DISPATCH_WAIT',
          severity: waitSec > 180 ? 'HIGH' : 'MEDIUM',
          is_delayed: true,
          elapsed_seconds: ageSec,
          explanation: `Food is ready and waiting for a rider (${waitSec}s). Dispatch sent ${dispatchOut.total_offers} offer(s) (${dispatchOut.expired_offers} expired, ${dispatchOut.rejected_offers} rejected).${dispatchOut.last_error ? ` Last note: ${dispatchOut.last_error}.` : ''}`,
          confidence: 0.95,
        };
      }
    }

    if (orderRow.assigned_rider_id && riderOut.status === 'OFFLINE') {
      return {
        category: 'RIDER_OFFLINE',
        severity: 'HIGH',
        is_delayed: true,
        elapsed_seconds: ageSec,
        explanation: `Assigned rider ${riderOut.rider_name} has not sent a GPS ping for ${riderOut.seconds_since_ping ?? '>60'}s and is currently marked OFFLINE.`,
        confidence: 0.96,
      };
    }

    if (orderRow.status === 'PICKED_UP' && riderOut.assigned) {
      const inTransitSec = Math.round((now - (orderRow.picked_up_at || orderRow.placed_at)) / 1000);
      if (riderOut.speed_mps < 2 && inTransitSec > 300) {
        return {
          category: 'TRAFFIC_OR_SLOW_SPEED',
          severity: 'MEDIUM',
          is_delayed: true,
          elapsed_seconds: ageSec,
          explanation: `Rider is moving slowly (${Math.round(riderOut.speed_mps * 3.6)} km/h) ${riderOut.distance_to_next_stop_km ?? '?'} km from dropoff — likely traffic congestion.`,
          confidence: 0.87,
        };
      }
      if (orderRow.eta_seconds && inTransitSec + orderRow.eta_seconds > orderRow.promised_eta_seconds + 180) {
        return {
          category: 'SURGE_CONGESTION',
          severity: 'MEDIUM',
          is_delayed: true,
          elapsed_seconds: ageSec,
          explanation: `High demand/surge (${orderRow.surge_multiplier}x) is extending delivery time beyond the initial estimate.`,
          confidence: 0.85,
        };
      }
    }

    return {
      category: 'ON_TIME',
      severity: 'NONE',
      is_delayed: false,
      elapsed_seconds: ageSec,
      explanation: `Order is progressing normally in status ${orderRow.status}.`,
      confidence: 0.95,
    };
  }

  function composeGroundedAnswer({ question, orderOut, paymentOut, riderOut, dispatchOut, delay }) {
    const q = String(question || '').toLowerCase();
    const etaMin = orderOut.eta_seconds != null ? Math.max(1, Math.round(orderOut.eta_seconds / 60)) : null;

    if (q.includes('late') || q.includes('delay') || q.includes('why') || q.includes('slow')) {
      const parts = [
        `Your order ${orderOut.order_id} is currently ${orderOut.status}.`,
        `Delay assessment (${delay.category}): ${delay.explanation}`,
      ];
      if (orderOut.status !== 'DELIVERED' && orderOut.status !== 'CANCELLED' && etaMin !== null) {
        parts.push(`Current live ETA is about ${etaMin} min (${orderOut.eta_seconds}s).`);
      }
      if (riderOut.assigned && riderOut.distance_to_next_stop_km !== null) {
        parts.push(
          `Assigned rider ${riderOut.rider_name} is ${riderOut.status} and ${riderOut.distance_to_next_stop_km} km from ${riderOut.next_stop}.`,
        );
      }
      return parts.join(' ');
    }

    if (q.includes('pay') || q.includes('bill') || q.includes('charge') || q.includes('total')) {
      return `Order ${orderOut.order_id} total is ${orderOut.total} (status: ${orderOut.status}, payment status: ${paymentOut.payment_status}).`;
    }

    // Default: "where is my order?"
    const parts = [`Your order ${orderOut.order_id} from ${orderOut.restaurant_name} is currently ${orderOut.status}.`];

    if (orderOut.status === 'PLACED') {
      parts.push(
        paymentOut.payment_status === 'SUCCEEDED'
          ? 'Payment is confirmed and the restaurant is reviewing your order.'
          : `Payment status is ${paymentOut.payment_status}; acceptance starts after payment succeeds.`,
      );
    } else if (orderOut.status === 'ACCEPTED') {
      parts.push('The restaurant has accepted your order and is preparing your food.');
    } else if (orderOut.status === 'READY') {
      if (riderOut.assigned) {
        parts.push(
          `Your food is ready and rider ${riderOut.rider_name} (${riderOut.status}) is heading to ${riderOut.next_stop}${riderOut.distance_to_next_stop_km !== null ? ` (${riderOut.distance_to_next_stop_km} km away)` : ''}.`,
        );
      } else {
        parts.push(
          `Your food is ready and our dispatch system is assigning a rider (${dispatchOut.total_offers} offer(s) sent so far).`,
        );
      }
    } else if (orderOut.status === 'PICKED_UP') {
      parts.push(
        `Rider ${riderOut.rider_name || 'assigned rider'} has picked up your order${riderOut.distance_to_next_stop_km !== null ? ` and is ${riderOut.distance_to_next_stop_km} km from your dropoff` : ''}.`,
      );
      if (orderOut.batch_id) {
        parts.push('This order is part of an optimized 2-order batched route.');
      }
    } else if (orderOut.status === 'DELIVERED') {
      parts.push('Your order has been delivered.');
    } else if (orderOut.status === 'CANCELLED') {
      parts.push(orderOut.cancel_reason ? `Reason: ${orderOut.cancel_reason}.` : 'The order was cancelled.');
    }

    if (orderOut.status !== 'DELIVERED' && orderOut.status !== 'CANCELLED' && etaMin !== null) {
      parts.push(`Estimated arrival: ~${etaMin} min (${orderOut.eta_seconds}s).`);
    }
    return parts.join(' ');
  }

  async function maybeRefineWithGemini({ question, groundedAnswer, toolCalls, orderOut, riderOut, delay }) {
    if (!config.geminiApiKey) return { text: null, model: null, error: 'not_configured' };

    const modelsToTry = [
      config.geminiModel || 'gemini-3.5-flash-lite',
      'gemini-3.5-flash-lite',
      'gemini-3.8-flash',
      'gemini-flash-lite-latest',
    ].filter((m, i, arr) => arr.indexOf(m) === i);

    const prompt = [
      'You are Tomato Live AI Support, a helpful, concise real-time food delivery assistant.',
      'Answer the customer directly based on their question and the exact completed stages of their order.',
      `CRITICAL GROUNDING RULES:`,
      `- The exact current order status MUST be explicitly named as "${orderOut.status}".`,
      `- Completed stages so far: ${orderOut.completed_stages.join(' -> ')}.`,
      `- Next expected stage: ${orderOut.next_stage || 'NONE (terminal state)'}.`,
      `- Never invent a status, rider name, ETA, distance, or refund promise not present in the tool outputs.`,
      `- If the customer asks "why is it late?" or about delays, reference the real delay classification (${delay.category}) and explanation.`,
      `- Keep the reply warm, natural, and crisp (2-4 short sentences max). Include live ETA in minutes if not delivered/cancelled.`,
      '',
      `Customer question: ${question}`,
      `Live rider snapshot: ${JSON.stringify(riderOut)}`,
      `Full verified tool outputs: ${JSON.stringify(toolCalls)}`,
      `Verified baseline facts: ${groundedAnswer}`,
    ].join('\n');

    let lastErr = null;
    for (const model of modelsToTry) {
      try {
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(config.geminiApiKey)}`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-goog-api-key': config.geminiApiKey,
            },
            body: JSON.stringify({
              contents: [{ role: 'user', parts: [{ text: prompt }] }],
              generationConfig: { temperature: 0.2, maxOutputTokens: 220 },
            }),
            signal: AbortSignal.timeout(7000),
          },
        );
        if (!res.ok) {
          lastErr = `http_${res.status}_${model}`;
          continue;
        }
        const data = await res.json();
        const text = data?.candidates?.[0]?.content?.parts
          ?.map((p) => p.text || '')
          .join('')
          .trim();
        // Safety guardrail: must actually mention real order status to prevent hallucinated state
        if (text && text.toUpperCase().includes(orderOut.status)) {
          return { text, model, error: null };
        }
        lastErr = `guardrail_rejected_${model}`;
      } catch (err) {
        lastErr = err?.name === 'TimeoutError' ? `timeout_${model}` : `network_${model}`;
      }
    }

    return { text: null, model: null, error: lastErr };
  }

  async function ask({ body, actor }) {
    const question = typeof body.question === 'string' && body.question.trim()
      ? body.question.trim()
      : 'Where is my order?';
    let orderId = body.order_id;

    // Allow mentioning order id inline inside question (e.g. "where is ord_abc123?")
    if (!orderId) {
      const m = question.match(/\bord_[a-f0-9]+\b/i);
      if (m) orderId = m[0];
    }

    if (!orderId) {
      throw Errors.badRequest(
        'MISSING_ORDER_ID',
        'Please provide order_id (or include the order ID in your question) so support can look up live order data.',
      );
    }

    // Access check if authenticated as non-admin customer
    const rawOrder = db.prepare('SELECT customer_id, restaurant_id, assigned_rider_id FROM orders WHERE id = ?').get(orderId);
    if (rawOrder && actor && actor.role !== 'admin') {
      const allowed =
        (actor.role === 'customer' && rawOrder.customer_id === actor.userId) ||
        (actor.role === 'restaurant' && rawOrder.restaurant_id === actor.restaurantId) ||
        (actor.role === 'rider' && rawOrder.assigned_rider_id === actor.riderId);
      if (!allowed) {
        throw Errors.forbidden('You can only ask support about your own orders');
      }
    }

    const result = runTools(orderId);
    if (!result.found) {
      const answer = `I could not find order '${orderId}' in Tomato Live. Please verify the order ID — I will never guess or invent an order status.`;
      return {
        order_id: orderId,
        found: false,
        grounded_status: null,
        answer,
        delay_classification: null,
        tool_calls: result.toolCalls,
        source: 'deterministic_tool_grounding',
      };
    }

    const baseAnswer = composeGroundedAnswer({ question, ...result });
    const llmResult = await maybeRefineWithGemini({
      question,
      groundedAnswer: baseAnswer,
      toolCalls: result.toolCalls,
      orderOut: result.orderOut,
      riderOut: result.riderOut,
      delay: result.delay,
    });
    const finalAnswer = llmResult.text || baseAnswer;

    // Persist ops delay classification on the order row
    db.prepare('UPDATE orders SET delay_reason = ? WHERE id = ?').run(
      result.delay.category,
      orderId,
    );

    const logId = `sup_${crypto.randomBytes(6).toString('hex')}`;
    db.prepare(
      `INSERT INTO support_logs (id, order_id, user_id, question, answer, delay_category, tool_calls_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      logId,
      orderId,
      actor?.userId || null,
      question,
      finalAnswer,
      result.delay.category,
      JSON.stringify(result.toolCalls),
      Date.now(),
    );

    return {
      support_id: logId,
      order_id: orderId,
      found: true,
      grounded_status: result.orderOut.status,
      completed_stages: result.orderOut.completed_stages,
      next_stage: result.orderOut.next_stage,
      payment_status: result.paymentOut.payment_status,
      eta_seconds: result.orderOut.eta_seconds,
      answer: finalAnswer,
      delay_classification: result.delay,
      tool_calls: result.toolCalls,
      source: llmResult.text ? `gemini:${llmResult.model}` : 'deterministic_tool_grounding',
      ...(llmResult.text ? {} : { gemini_fallback_reason: llmResult.error }),
    };
  }

  function getOpsDelayReport() {
    const activeOrders = db
      .prepare("SELECT * FROM orders WHERE status NOT IN ('DELIVERED', 'CANCELLED') ORDER BY placed_at ASC LIMIT 200")
      .all();

    const breakdown = {};
    const items = [];
    for (const orderRow of activeOrders) {
      const result = runTools(orderRow.id);
      if (!result.found) continue;
      const cat = result.delay.category;
      breakdown[cat] = (breakdown[cat] || 0) + 1;
      items.push({
        order_id: orderRow.id,
        status: orderRow.status,
        restaurant_name: result.orderOut.restaurant_name,
        category: cat,
        severity: result.delay.severity,
        is_delayed: result.delay.is_delayed,
        explanation: result.delay.explanation,
        eta_seconds: orderRow.eta_seconds,
      });
    }

    return {
      total_active_orders: items.length,
      delayed_count: items.filter((i) => i.is_delayed).length,
      breakdown,
      orders: items.sort((a, b) => Number(b.is_delayed) - Number(a.is_delayed)),
    };
  }

  return {
    ask,
    getOpsDelayReport,
  };
}
