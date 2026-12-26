// Tomato Live — Realtime Command Center & Multi-Role Frontend
const state = {
  adminToken: null,
  sampleCustomerId: null,
  overview: null,
  selectedOrderId: null,
  selectedRiderId: null,
  opsStream: null,
  orderStream: null,
  trackedOrder: null,
  mapPoints: [],
  feedItems: [],
  simRunning: false,
  riderSilentTimers: new Set(),
};

const $ = (id) => document.getElementById(id);

function toast(message, type = 'ok') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  $('toastContainer').appendChild(el);
  setTimeout(() => el.remove(), 3600);
}

function fmtEta(sec) {
  if (sec == null) return '—';
  if (sec <= 0) return 'Arrived';
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

function fmtTime(ts) {
  if (!ts) return '';
  return new Date(ts).toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function statusBadge(status) {
  const map = {
    PLACED: 'badge-amber',
    ACCEPTED: 'badge-cyan',
    READY: 'badge-purple',
    PICKED_UP: 'badge-cyan',
    DELIVERED: 'badge-green',
    CANCELLED: 'badge-red',
    SUCCEEDED: 'badge-green',
    PENDING: 'badge-amber',
    FAILED: 'badge-red',
    ONLINE: 'badge-green',
    OFFLINE: 'badge',
  };
  return `<span class="badge ${map[status] || ''}">${status}</span>`;
}

async function api(path, { method = 'GET', body = null, headers = {}, token = state.adminToken } = {}) {
  const h = { ...headers };
  if (body !== null) h['Content-Type'] = 'application/json';
  if (token) h['Authorization'] = `Bearer ${token}`;
  const res = await fetch(path, { method, headers: h, body: body !== null ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) {
    const errMsg = data?.error?.message || `HTTP ${res.status}`;
    const err = new Error(errMsg);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return { data, headers: res.headers, status: res.status };
}

function pushFeed(eventType, title, desc) {
  state.feedItems.unshift({ eventType, title, desc, ts: Date.now() });
  if (state.feedItems.length > 60) state.feedItems.pop();
  renderFeed();
}

function renderFeed() {
  const feed = $('eventFeed');
  if (state.feedItems.length === 0) {
    feed.innerHTML = `<div class="empty-state">Waiting for realtime events… Click <strong>Run Live Demo Wave</strong> to watch live dispatch.</div>`;
    return;
  }
  feed.innerHTML = state.feedItems
    .map(
      (item) => `
      <div class="feed-item ev-${item.eventType}">
        <div class="feed-top">
          <span>${item.title}</span>
          <span class="feed-time">${fmtTime(item.ts)}</span>
        </div>
        <div class="feed-desc">${item.desc}</div>
      </div>`,
    )
    .join('');
}

// ==========================================
// Bootstrap & Realtime SSE Streams
// ==========================================
async function bootstrap() {
  resetIdempotencyKey();
  try {
    const { data } = await api('/api/demo/bootstrap', { token: null });
    state.adminToken = data.admin_token;
    state.sampleCustomerId = data.sample_customer_id;
    applyOverview(data.overview);
    if (state.selectedOrderId) {
      loadSupportHistory(state.selectedOrderId);
    }
    connectOpsStream();
    refreshDelays();
  } catch (err) {
    toast('Failed to initialize Tomato Live: ' + err.message, 'err');
  }
}

function applyOverview(ov) {
  if (!ov) return;
  state.overview = ov;

  // Pick initial selections cleanly
  if (!state.selectedOrderId && ov.orders.length > 0) {
    state.selectedOrderId = ov.orders[0].id;
  }
  if (!state.selectedRiderId && ov.riders.length > 0) {
    state.selectedRiderId = ov.riders[0].id;
  }

  renderKpis();
  renderOrdersTable();
  renderSelectors();
  renderKitchenOrders();
  renderRiderConsole();
}

async function refreshOverview() {
  try {
    const { data } = await api('/api/ops/overview');
    applyOverview(data);
  } catch {
    // ignore transient poll failures
  }
}

function connectOpsStream() {
  if (state.opsStream) state.opsStream.close();
  const tokenParam = state.adminToken ? `?token=${encodeURIComponent(state.adminToken)}` : '';
  const es = new EventSource(`/api/ops/stream${tokenParam}`);
  state.opsStream = es;

  es.onopen = () => {
    $('connPill').classList.remove('offline');
    $('connText').textContent = 'Live SSE';
  };
  es.onerror = () => {
    $('connPill').classList.add('offline');
    $('connText').textContent = 'Reconnecting…';
  };

  es.addEventListener('snapshot', (e) => {
    applyOverview(JSON.parse(e.data));
  });

  es.addEventListener('order_created', (e) => {
    const order = JSON.parse(e.data);
    upsertOrder(order);
    pushFeed('order_created', 'ORDER PLACED', `${order.id} · ${order.restaurant_name} · ₹${order.total}`);
    refreshOverviewDebounced();
  });

  es.addEventListener('order_updated', (e) => {
    const order = JSON.parse(e.data);
    upsertOrder(order);
    pushFeed('status_changed', `STATUS → ${order.status}`, `${order.id} · payment ${order.payment_status}`);
    refreshOverviewDebounced();
  });

  es.addEventListener('offer_created', (e) => {
    const d = JSON.parse(e.data);
    pushFeed(
      'offer_created',
      d.is_batched ? 'BATCHED OFFER SENT' : 'DISPATCH OFFER SENT',
      `${d.order_id} → ${d.rider_id} (${d.distance_km} km · surge ${d.surge_multiplier}x)`,
    );
    refreshOverviewDebounced();
    if (d.rider_id === state.selectedRiderId) loadRiderOffers();
  });

  es.addEventListener('offer_expired', (e) => {
    const d = JSON.parse(e.data);
    pushFeed('offer_expired', 'OFFER EXPIRED (30s)', `${d.order_id} moved to next nearest rider`);
    refreshOverviewDebounced();
  });

  es.addEventListener('rider_assigned', (e) => {
    const d = JSON.parse(e.data);
    if (d.order) upsertOrder(d.order);
    pushFeed(
      'rider_assigned',
      d.batch_id ? 'RIDER ASSIGNED (BATCHED)' : 'RIDER ASSIGNED',
      `${d.order_id} locked to ${d.rider_id}${d.batch_id ? ' · ' + d.batch_id : ''}`,
    );
    refreshOverviewDebounced();
  });

  es.addEventListener('rider_location', (e) => {
    const d = JSON.parse(e.data);
    if (!state.overview) return;
    const rider = state.overview.riders.find((r) => r.id === d.rider_id);
    if (rider) {
      rider.lat = d.lat;
      rider.lng = d.lng;
      rider.heading = d.heading;
      rider.speed_mps = d.speed_mps;
      rider.status = 'ONLINE';
      rider.seconds_since_ping = 0;
    }
  });

  es.addEventListener('rider_offline', (e) => {
    const d = JSON.parse(e.data);
    if (state.overview) {
      const rider = state.overview.riders.find((r) => r.id === d.rider_id);
      if (rider) rider.status = 'OFFLINE';
    }
    pushFeed('rider_offline', 'RIDER OFFLINE (>60s silent)', `${d.rider_id} removed from active dispatch`);
    renderKpis();
  });
}

let debouncedTimer = null;
function refreshOverviewDebounced() {
  if (debouncedTimer) return;
  debouncedTimer = setTimeout(() => {
    debouncedTimer = null;
    refreshOverview();
  }, 350);
}

function upsertOrder(order) {
  if (!state.overview) return;
  const idx = state.overview.orders.findIndex((o) => o.id === order.id);
  if (idx >= 0) state.overview.orders[idx] = order;
  else state.overview.orders.unshift(order);
  if (!state.selectedOrderId) state.selectedOrderId = order.id;
  renderOrdersTable();
  renderKitchenOrders();
  renderRiderConsole();
}

// ==========================================
// Rendering
// ==========================================
function renderKpis() {
  const m = state.overview?.metrics;
  if (!m) return;
  $('kpiActiveOrders').textContent = m.active_orders;
  $('kpiTotalOrders').textContent = m.total_orders;
  $('kpiBatched').textContent = m.batched_orders;
  $('kpiOnlineRiders').textContent = m.online_riders;
  $('kpiTotalRiders').textContent = m.total_riders;
  $('kpiPendingOffers').textContent = m.pending_offers;
  $('kpiLatency').innerHTML = `${m.dispatch?.latency_ms?.p95 ?? 0}<small>ms</small>`;
  $('kpiSurge').innerHTML = `${Number(m.max_surge || 1).toFixed(2).replace(/\.00$/, '.0')}<small>x</small>`;
  $('kpiSurgeLevel').textContent = m.max_surge >= 1.5 ? 'High surge active' : m.max_surge > 1 ? 'Moderate surge' : 'Normal demand';
  $('kpiDoubleAssign').textContent = m.double_assignments;
  $('kpiCapViolations').textContent = m.capacity_violations;
}

function renderOrdersTable() {
  const tbody = $('ordersTableBody');
  const filter = $('opsStatusFilter').value;
  let orders = state.overview?.orders || [];
  if (filter) orders = orders.filter((o) => o.status === filter);

  if (orders.length === 0) {
    tbody.innerHTML = `<tr><td colspan="8" class="empty-state">No orders yet. Click <strong>Run Live Demo Wave</strong> or place one in <em>Order &amp; Pay</em>.</td></tr>`;
    return;
  }

  tbody.innerHTML = orders
    .slice(0, 40)
    .map(
      (o) => `
      <tr data-order-id="${o.id}">
        <td class="mono">${o.id.slice(0, 12)}</td>
        <td>${o.restaurant_name || o.restaurant_id}</td>
        <td>${statusBadge(o.status)}</td>
        <td>${statusBadge(o.payment_status)}</td>
        <td class="mono">${o.assigned_rider_id ? o.assigned_rider_id.slice(0, 10) : '—'}</td>
        <td class="mono">${['DELIVERED', 'CANCELLED'].includes(o.status) ? '—' : fmtEta(o.eta_seconds)}</td>
        <td class="mono">₹${Number(o.total).toFixed(0)}</td>
        <td>
          ${o.batch_id ? `<span class="badge badge-purple">BATCH</span>` : ''}
          ${o.surge_multiplier > 1 ? `<span class="badge badge-amber">${o.surge_multiplier}x</span>` : ''}
        </td>
      </tr>`,
    )
    .join('');

  tbody.querySelectorAll('tr[data-order-id]').forEach((tr) => {
    tr.addEventListener('click', () => {
      state.selectedOrderId = tr.dataset.orderId;
      switchTab('track');
      $('trackOrderSelect').value = state.selectedOrderId;
      subscribeOrderTracking(state.selectedOrderId);
    });
  });
}

function renderSelectors() {
  const ov = state.overview;
  if (!ov) return;

  // Restaurant select
  const restSel = $('orderRestaurant');
  const prevRest = restSel.value;
  restSel.innerHTML = ov.restaurants
    .map((r) => `<option value="${r.id}">${r.name}</option>`)
    .join('');
  if (prevRest && ov.restaurants.some((r) => r.id === prevRest)) restSel.value = prevRest;

  // Track order select
  const trackSel = $('trackOrderSelect');
  trackSel.innerHTML =
    ov.orders.length === 0
      ? `<option value="">No orders yet</option>`
      : ov.orders.map((o) => `<option value="${o.id}">${o.id} · ${o.status} (₹${o.total})</option>`).join('');
  if (state.selectedOrderId && ov.orders.some((o) => o.id === state.selectedOrderId)) {
    trackSel.value = state.selectedOrderId;
  }

  // Rider select
  const riderSel = $('riderSelect');
  riderSel.innerHTML = ov.riders
    .map((r) => `<option value="${r.id}">${r.name} (${r.active_orders}/${r.capacity} · ${r.status})</option>`)
    .join('');
  if (state.selectedRiderId && ov.riders.some((r) => r.id === state.selectedRiderId)) {
    riderSel.value = state.selectedRiderId;
  }
}

function renderKitchenOrders() {
  const box = $('kitchenOrders');
  const orders = state.overview?.orders || [];
  if (orders.length === 0) {
    box.innerHTML = `<div class="empty-state">No orders yet. Place an order on the left!</div>`;
    return;
  }

  box.innerHTML = orders
    .slice(0, 18)
    .map(
      (o) => `
      <div class="action-card">
        <div class="action-card-top">
          <strong class="mono">${o.id}</strong>
          <div>${statusBadge(o.payment_status)} ${statusBadge(o.status)}</div>
        </div>
        <div class="action-card-meta">${o.restaurant_name} · ₹${o.total} · ${o.assigned_rider_id ? 'Rider: ' + o.assigned_rider_id : 'Unassigned'}</div>
        <div class="action-card-btns">
          ${o.payment_status !== 'SUCCEEDED' ? `<button class="btn btn-mini btn-green" data-pay="${o.id}">Send Signed Payment Webhook</button>` : ''}
          ${o.status === 'PLACED' ? `<button class="btn btn-mini btn-amber" data-status="${o.id}" data-next="ACCEPTED">Accept Order</button>` : ''}
          ${o.status === 'ACCEPTED' ? `<button class="btn btn-mini btn-primary" data-status="${o.id}" data-next="READY">Mark READY → Dispatch</button>` : ''}
          ${['PLACED', 'ACCEPTED', 'READY'].includes(o.status) ? `<button class="btn btn-mini btn-danger" data-status="${o.id}" data-next="CANCELLED">Cancel</button>` : ''}
          <button class="btn btn-mini btn-ghost" data-track="${o.id}">Track</button>
        </div>
      </div>`,
    )
    .join('');

  box.querySelectorAll('[data-pay]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const { data } = await api(`/api/demo/pay/${btn.dataset.pay}`, { method: 'POST', body: {} });
        toast(`Webhook verified (${data.signature_header.slice(0, 26)}…) · PAID!`);
        refreshOverview();
      } catch (err) {
        toast(err.message, 'err');
      }
    });
  });

  box.querySelectorAll('[data-status]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api(`/api/orders/${btn.dataset.status}/status`, {
          method: 'POST',
          body: { status: btn.dataset.next },
        });
        toast(`Order ${btn.dataset.status.slice(0, 10)} → ${btn.dataset.next}`);
        refreshOverview();
      } catch (err) {
        toast(err.message, 'err');
      }
    });
  });

  box.querySelectorAll('[data-track]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.selectedOrderId = btn.dataset.track;
      switchTab('track');
      $('trackOrderSelect').value = state.selectedOrderId;
      subscribeOrderTracking(state.selectedOrderId);
    });
  });
}

async function renderRiderConsole() {
  const ov = state.overview;
  if (!ov || !state.selectedRiderId) return;
  const rider = ov.riders.find((r) => r.id === state.selectedRiderId);
  if (!rider) return;

  $('riderProfileCard').innerHTML = `
    <div class="rider-card">
      <div>
        <div style="font-weight:700;font-size:15px;">${rider.name} ${statusBadge(rider.status)}</div>
        <div class="mono" style="color:var(--muted);margin-top:3px;">${rider.id} · Load ${rider.active_orders}/${rider.capacity} · ${rider.total_deliveries} deliveries</div>
        <div class="mono" style="color:var(--muted);margin-top:3px;font-size:11px;">GPS: ${rider.lat != null && rider.lng != null ? `${rider.lat.toFixed(5)}, ${rider.lng.toFixed(5)}` : 'No GPS yet'}${rider.seconds_since_ping != null ? ` (${rider.seconds_since_ping}s ago)` : ''}</div>
      </div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;">
        <button class="btn btn-mini btn-green" id="btnRiderPing">Send GPS Ping</button>
        <button class="btn btn-mini btn-ghost" id="btnRiderBrowserGps">Use Browser GPS</button>
      </div>
    </div>`;

  $('btnRiderPing').addEventListener('click', async () => {
    const baseLat = rider.lat ?? ov.city_center.lat;
    const baseLng = rider.lng ?? ov.city_center.lng;
    try {
      await api(`/api/riders/${rider.id}/location`, {
        method: 'POST',
        body: {
          lat: baseLat + (Math.random() - 0.5) * 0.002,
          lng: baseLng + (Math.random() - 0.5) * 0.002,
          speed_mps: 8.5,
        },
      });
      toast(`GPS ping ingested for ${rider.name}`);
      refreshOverview();
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  $('btnRiderBrowserGps').addEventListener('click', () => {
    if (!navigator.geolocation) {
      toast('Browser Geolocation is not supported here', 'err');
      return;
    }
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        try {
          await api(`/api/riders/${rider.id}/location`, {
            method: 'POST',
            body: {
              lat: pos.coords.latitude,
              lng: pos.coords.longitude,
              speed_mps: pos.coords.speed ?? 0,
              heading: pos.coords.heading ?? null,
            },
          });
          toast(`Live browser GPS sent for ${rider.name}`);
          refreshOverview();
        } catch (err) {
          toast(err.message, 'err');
        }
      },
      (err) => {
        toast(`Browser GPS unavailable: ${err.message}`, 'err');
      },
      { enableHighAccuracy: true, timeout: 8000 },
    );
  });

  const activeBox = $('riderActiveOrders');
  const assigned = ov.orders.filter(
    (o) => o.assigned_rider_id === rider.id && ['READY', 'PICKED_UP'].includes(o.status),
  );
  if (assigned.length === 0) {
    activeBox.innerHTML = `<div class="empty-state">No active orders assigned to this rider.</div>`;
  } else {
    activeBox.innerHTML = assigned
      .map(
        (o) => `
        <div class="action-card">
          <div class="action-card-top">
            <strong class="mono">${o.id}</strong>
            <div>${o.batch_id ? `<span class="badge badge-purple">${o.batch_id}</span> ` : ''}${statusBadge(o.status)}</div>
          </div>
          <div class="action-card-meta">${o.restaurant_name} · ETA ${fmtEta(o.eta_seconds)}</div>
          <div class="action-card-btns">
            ${o.status === 'READY' ? `<button class="btn btn-mini btn-primary" data-rstat="${o.id}" data-rnext="PICKED_UP">Mark PICKED_UP</button>` : ''}
            ${o.status === 'PICKED_UP' ? `<button class="btn btn-mini btn-green" data-rstat="${o.id}" data-rnext="DELIVERED">Mark DELIVERED</button>` : ''}
          </div>
        </div>`,
      )
      .join('');
    activeBox.querySelectorAll('[data-rstat]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await api(`/api/orders/${btn.dataset.rstat}/status`, {
            method: 'POST',
            body: { status: btn.dataset.rnext },
          });
          toast(`Marked ${btn.dataset.rnext}`);
          refreshOverview();
          loadRiderOffers();
        } catch (err) {
          toast(err.message, 'err');
        }
      });
    });
  }

  loadRiderOffers();
}

async function loadRiderOffers() {
  if (!state.selectedRiderId || !state.adminToken) return;
  try {
    const { data } = await api(`/api/riders/${state.selectedRiderId}/offers`);
    const list = $('riderOffersList');
    if (!data.offers || data.offers.length === 0) {
      list.innerHTML = `<div class="empty-state">No pending offers right now.</div>`;
      return;
    }
    list.innerHTML = data.offers
      .map(
        (off) => `
        <div class="action-card" style="border-color:rgba(245,166,35,0.4);">
          <div class="action-card-top">
            <strong class="mono">${off.order_id}</strong>
            <span class="badge badge-amber">${off.seconds_remaining}s left</span>
          </div>
          <div class="action-card-meta">
            Offer <span class="mono">${off.offer_id}</span> · ${off.distance_km} km away · ₹${off.total}
            ${off.is_batched ? '<span class="badge badge-purple">BATCH ROUTE</span>' : ''}
          </div>
          <div class="action-card-btns">
            <button class="btn btn-mini btn-green" data-accept="${off.offer_id}">Accept Offer</button>
            <button class="btn btn-mini btn-danger" data-reject="${off.offer_id}">Reject</button>
          </div>
        </div>`,
      )
      .join('');

    list.querySelectorAll('[data-accept]').forEach((b) => {
      b.addEventListener('click', async () => {
        try {
          const { data: res } = await api(
            `/api/riders/${state.selectedRiderId}/offers/${b.dataset.accept}/accept`,
            { method: 'POST', body: {} },
          );
          toast(`Offer accepted! Order ${res.order_id} assigned.`);
          refreshOverview();
          loadRiderOffers();
        } catch (err) {
          toast(err.message, 'err');
        }
      });
    });

    list.querySelectorAll('[data-reject]').forEach((b) => {
      b.addEventListener('click', async () => {
        try {
          await api(`/api/riders/${state.selectedRiderId}/offers/${b.dataset.reject}/reject`, {
            method: 'POST',
            body: {},
          });
          toast('Offer rejected — moving to next nearest rider');
          loadRiderOffers();
        } catch (err) {
          toast(err.message, 'warn');
        }
      });
    });
  } catch {
    // ignore
  }
}

async function refreshDelays() {
  try {
    const { data } = await api('/api/ops/delays');
    const el = $('delayList');
    if (!data.orders || data.orders.length === 0) {
      el.innerHTML = `<div class="empty-state">No active orders to classify.</div>`;
      return;
    }
    el.innerHTML = data.orders
      .slice(0, 12)
      .map(
        (d) => `
        <div class="delay-card">
          <div class="delay-head">
            <span class="mono" style="font-weight:600;">${d.order_id.slice(0, 12)}</span>
            <span class="badge ${d.is_delayed ? 'badge-red' : 'badge-green'}">${d.category}</span>
          </div>
          <div class="delay-body">${d.explanation}</div>
        </div>`,
      )
      .join('');
  } catch {
    // ignore
  }
}

// ==========================================
// Customer Order SSE Tracking
// ==========================================
function subscribeOrderTracking(orderId) {
  if (state.orderStream) {
    state.orderStream.close();
    state.orderStream = null;
  }
  if (!orderId || !state.adminToken) return;
  loadSupportHistory(orderId);
  const es = new EventSource(`/api/orders/${orderId}/track?token=${encodeURIComponent(state.adminToken)}`);
  state.orderStream = es;

  es.addEventListener('snapshot', (e) => {
    state.trackedOrder = JSON.parse(e.data);
    renderTrackedOrder();
  });
  es.addEventListener('status_changed', (e) => {
    const d = JSON.parse(e.data);
    if (d.order) state.trackedOrder = d.order;
    else if (state.trackedOrder) {
      state.trackedOrder.status = d.status;
      state.trackedOrder.eta_seconds = d.eta_seconds;
    }
    renderTrackedOrder();
  });
  es.addEventListener('payment_updated', (e) => {
    const d = JSON.parse(e.data);
    if (d.order) state.trackedOrder = d.order;
    renderTrackedOrder();
  });
  es.addEventListener('rider_assigned', (e) => {
    const d = JSON.parse(e.data);
    if (d.order) state.trackedOrder = d.order;
    renderTrackedOrder();
  });
  es.addEventListener('location_update', (e) => {
    const d = JSON.parse(e.data);
    if (state.trackedOrder) {
      state.trackedOrder.eta_seconds = d.eta_seconds;
      state.trackedOrder.rider_location = {
        lat: d.lat,
        lng: d.lng,
        speed_mps: d.speed_mps,
        heading: d.heading,
        status: 'ONLINE',
      };
      renderTrackedOrder();
    }
  });
}

function renderTrackedOrder() {
  const o = state.trackedOrder;
  const box = $('trackContent');
  if (!o) {
    box.innerHTML = `<div class="empty-state">Select an order to stream live tracking events.</div>`;
    return;
  }
  const steps = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED'];
  const idx = steps.indexOf(o.status);

  box.innerHTML = `
    <div class="track-hero">
      <div>
        <div style="font-size:12px;color:var(--muted);margin-bottom:4px;">${o.restaurant_name || o.restaurant_id}</div>
        <div style="font-size:19px;font-weight:800;" class="mono">${o.id}</div>
        <div style="margin-top:8px;display:flex;gap:6px;">
          ${statusBadge(o.status)}
          ${statusBadge(o.payment_status)}
          ${o.batch_id ? `<span class="badge badge-purple">BATCH ${o.batch_id}</span>` : ''}
        </div>
      </div>
      <div style="text-align:right;">
        <div class="eta-big">${o.status === 'DELIVERED' ? 'Done' : fmtEta(o.eta_seconds)}</div>
        <div class="eta-label">${o.status === 'DELIVERED' ? 'Delivered' : 'Live ETA (SSE)'}</div>
      </div>
    </div>

    <div class="stepper">
      ${steps
        .map((s, i) => {
          const cls = i < idx ? 'done' : i === idx ? 'current' : '';
          return `<div class="step ${cls}">${s}</div>`;
        })
        .join('')}
    </div>

    <div class="track-meta-grid">
      <div class="meta-tile"><label>Assigned Rider</label><strong>${o.rider?.name || o.assigned_rider_id || 'Awaiting dispatch'}</strong></div>
      <div class="meta-tile"><label>Order Total</label><strong>₹${Number(o.total).toFixed(2)} (${o.surge_multiplier}x surge)</strong></div>
      <div class="meta-tile"><label>Rider Live GPS</label><strong>${o.rider_location ? `${o.rider_location.lat.toFixed(5)}, ${o.rider_location.lng.toFixed(5)} (${o.rider_location.status || 'ONLINE'})` : 'No rider assigned yet'}</strong></div>
      <div class="meta-tile"><label>Rider Speed</label><strong>${o.rider_location ? `${Math.round((o.rider_location.speed_mps || 0) * 3.6)} km/h` : '—'}</strong></div>
    </div>

    <div class="track-map-wrap">
      <canvas class="track-map-canvas" id="trackMiniMap"></canvas>
      <div class="track-map-bar">
        <span><strong style="color:#ff4452;">●</strong> Pickup &nbsp; <strong style="color:#38bdf8;">●</strong> Dropoff &nbsp; <strong style="color:#1fd183;">●</strong> Rider Live GPS</span>
        ${o.assigned_rider_id && !['DELIVERED', 'CANCELLED'].includes(o.status) ? `<button class="btn btn-mini btn-green" id="btnTrackPingRider">Move Rider Ping</button>` : ''}
      </div>
    </div>

    <div class="section-subtitle" style="padding:0 0 8px;">Audit Timeline</div>
    <div class="timeline-list">
      ${(o.timeline || [])
        .slice()
        .reverse()
        .map(
          (t) => `
          <div class="tl-row">
            <span><strong>${t.event_type}</strong> <span style="color:var(--muted);">by ${t.actor_role || 'system'}</span></span>
            <span class="mono" style="color:var(--muted);">${fmtTime(t.created_at)}</span>
          </div>`,
        )
        .join('')}
    </div>`;

  renderTrackMiniMap(o);

  const pingBtn = $('btnTrackPingRider');
  if (pingBtn && o.assigned_rider_id) {
    pingBtn.addEventListener('click', async () => {
      const target = o.status === 'PICKED_UP' ? o.dropoff : o.pickup;
      const currLat = o.rider_location?.lat ?? o.pickup.lat - 0.006;
      const currLng = o.rider_location?.lng ?? o.pickup.lng - 0.006;
      const nextLat = currLat + (target.lat - currLat) * 0.35;
      const nextLng = currLng + (target.lng - currLng) * 0.35;
      try {
        await api(`/api/riders/${o.assigned_rider_id}/location`, {
          method: 'POST',
          body: { lat: nextLat, lng: nextLng, speed_mps: 9.2 },
        });
        toast('Rider GPS ping sent — live ETA updated');
      } catch (err) {
        toast(err.message, 'err');
      }
    });
  }
}

function renderTrackMiniMap(o) {
  const canvas = $('trackMiniMap');
  if (!canvas || !o) return;
  const rect = canvas.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return;

  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(rect.width * dpr);
  canvas.height = Math.round(rect.height * dpr);
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const w = rect.width;
  const h = rect.height;
  ctx.fillStyle = '#090c11';
  ctx.fillRect(0, 0, w, h);

  ctx.strokeStyle = 'rgba(255,255,255,0.04)';
  ctx.lineWidth = 1;
  for (let x = 0; x < w; x += 32) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke(); }
  for (let y = 0; y < h; y += 32) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke(); }

  const pts = [o.pickup, o.dropoff];
  if (o.rider_location && Number.isFinite(o.rider_location.lat) && Number.isFinite(o.rider_location.lng)) {
    pts.push({ lat: o.rider_location.lat, lng: o.rider_location.lng });
  }
  let minLat = Math.min(...pts.map((p) => p.lat));
  let maxLat = Math.max(...pts.map((p) => p.lat));
  let minLng = Math.min(...pts.map((p) => p.lng));
  let maxLng = Math.max(...pts.map((p) => p.lng));
  const padLat = Math.max(0.004, (maxLat - minLat) * 0.35);
  const padLng = Math.max(0.006, (maxLng - minLng) * 0.35);
  minLat -= padLat; maxLat += padLat; minLng -= padLng; maxLng += padLng;

  const project = (lat, lng) => ({
    x: ((lng - minLng) / (maxLng - minLng)) * (w - 40) + 20,
    y: h - (((lat - minLat) / (maxLat - minLat)) * (h - 36) + 18),
  });

  const pPick = project(o.pickup.lat, o.pickup.lng);
  const pDrop = project(o.dropoff.lat, o.dropoff.lng);

  // Dashed pickup -> dropoff planned path
  ctx.save();
  ctx.strokeStyle = 'rgba(255,255,255,0.16)';
  ctx.setLineDash([4, 4]);
  ctx.lineWidth = 1.5;
  ctx.beginPath(); ctx.moveTo(pPick.x, pPick.y); ctx.lineTo(pDrop.x, pDrop.y); ctx.stroke();
  ctx.restore();

  if (o.rider_location && Number.isFinite(o.rider_location.lat)) {
    const pRider = project(o.rider_location.lat, o.rider_location.lng);
    const target = o.status === 'PICKED_UP' ? pDrop : pPick;
    ctx.strokeStyle = '#1fd183';
    ctx.lineWidth = 2.2;
    ctx.beginPath(); ctx.moveTo(pRider.x, pRider.y); ctx.lineTo(target.x, target.y); ctx.stroke();

    ctx.fillStyle = 'rgba(31,209,131,0.22)';
    ctx.beginPath(); ctx.arc(pRider.x, pRider.y, 13, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#1fd183';
    ctx.beginPath(); ctx.arc(pRider.x, pRider.y, 6, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5; ctx.stroke();
  }

  ctx.fillStyle = '#ff4452';
  ctx.beginPath(); ctx.arc(pPick.x, pPick.y, 5.5, 0, Math.PI * 2); ctx.fill();
  ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.2; ctx.stroke();

  ctx.fillStyle = '#38bdf8';
  ctx.beginPath(); ctx.arc(pDrop.x, pDrop.y, 5.5, 0, Math.PI * 2); ctx.fill();
  ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.2; ctx.stroke();
}

// ==========================================
// Live Interactive Canvas Map (60fps)
// ==========================================
function renderCityMap() {
  const canvas = $('cityMap');
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return;

  const dpr = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(rect.width * dpr) || canvas.height !== Math.round(rect.height * dpr)) {
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const w = rect.width;
  const h = rect.height;
  ctx.clearRect(0, 0, w, h);

  // Dark city backdrop
  ctx.fillStyle = '#090c11';
  ctx.fillRect(0, 0, w, h);

  // Subtle city grid blocks
  ctx.strokeStyle = 'rgba(255,255,255,0.035)';
  ctx.lineWidth = 1;
  for (let x = 0; x < w; x += 36) {
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
  }
  for (let y = 0; y < h; y += 36) {
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
  }
  // Arterial avenues
  ctx.strokeStyle = 'rgba(255,255,255,0.065)';
  ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(0, h * 0.42); ctx.lineTo(w, h * 0.56); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(w * 0.35, 0); ctx.lineTo(w * 0.62, h); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(0, h * 0.72); ctx.lineTo(w, h * 0.25); ctx.stroke();

  const ov = state.overview;
  if (!ov) return;

  const centerLat = ov.city_center?.lat ?? 12.9716;
  const centerLng = ov.city_center?.lng ?? 77.5946;
  const spanLat = 0.052;
  const spanLng = 0.072;

  const project = (lat, lng) => ({
    x: w * 0.5 + ((lng - centerLng) / spanLng) * w,
    y: h * 0.5 - ((lat - centerLat) / spanLat) * h,
  });

  state.mapPoints = [];

  // Surge heat halos
  for (const z of ov.surge_zones || []) {
    if (z.multiplier <= 1.0) continue;
    const p = project(z.lat, z.lng);
    const radius = 58 + (z.multiplier - 1) * 40;
    const grad = ctx.createRadialGradient(p.x, p.y, 4, p.x, p.y, radius);
    const alpha = Math.min(0.32, 0.1 + (z.multiplier - 1) * 0.28);
    grad.addColorStop(0, `rgba(245, 166, 35, ${alpha})`);
    grad.addColorStop(1, 'rgba(245, 166, 35, 0)');
    ctx.fillStyle = grad;
    ctx.beginPath(); ctx.arc(p.x, p.y, radius, 0, Math.PI * 2); ctx.fill();
  }

  // Active delivery route polylines
  const activeOrders = ov.orders.filter((o) => !['DELIVERED', 'CANCELLED'].includes(o.status));
  for (const o of activeOrders) {
    const pPickup = project(o.pickup.lat, o.pickup.lng);
    const pDrop = project(o.dropoff.lat, o.dropoff.lng);
    const isBatched = Boolean(o.batch_id);
    const strokeCol = isBatched ? 'rgba(167,139,250,0.65)' : 'rgba(56,189,248,0.48)';

    // Dropoff marker
    ctx.fillStyle = isBatched ? '#a78bfa' : '#38bdf8';
    ctx.beginPath(); ctx.arc(pDrop.x, pDrop.y, 4, 0, Math.PI * 2); ctx.fill();
    state.mapPoints.push({ x: pDrop.x, y: pDrop.y, r: 9, label: `Dropoff · ${o.id}`, sub: `${o.status} · ETA ${fmtEta(o.eta_seconds)}` });

    if (o.rider_location) {
      const pRider = project(o.rider_location.lat, o.rider_location.lng);
      ctx.save();
      ctx.strokeStyle = o.status === 'PICKED_UP' ? strokeCol : 'rgba(245,166,35,0.45)';
      ctx.lineWidth = o.status === 'PICKED_UP' ? 2 : 1.5;
      ctx.setLineDash(o.status === 'PICKED_UP' ? [] : [5, 5]);
      ctx.beginPath();
      ctx.moveTo(pRider.x, pRider.y);
      const target = o.status === 'PICKED_UP' ? pDrop : pPickup;
      ctx.lineTo(target.x, target.y);
      ctx.stroke();
      ctx.restore();
    }
  }

  // Restaurants
  for (const r of ov.restaurants) {
    const p = project(r.lat, r.lng);
    ctx.fillStyle = 'rgba(255, 68, 82, 0.22)';
    ctx.beginPath(); ctx.arc(p.x, p.y, 12, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#ff4452';
    ctx.beginPath(); ctx.arc(p.x, p.y, 5.5, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.2; ctx.stroke();
    state.mapPoints.push({ x: p.x, y: p.y, r: 13, label: r.name, sub: r.cuisine });
  }

  // Riders
  for (const rd of ov.riders) {
    if (rd.lat == null || rd.lng == null) continue;
    const p = project(rd.lat, rd.lng);
    const offline = rd.status !== 'ONLINE';
    const busy = rd.active_orders > 0;
    const color = offline ? '#556070' : busy ? '#38bdf8' : '#1fd183';

    if (!offline) {
      ctx.fillStyle = busy ? 'rgba(56,189,248,0.18)' : 'rgba(31,209,131,0.16)';
      ctx.beginPath(); ctx.arc(p.x, p.y, busy ? 11 : 8, 0, Math.PI * 2); ctx.fill();
    }

    ctx.fillStyle = color;
    ctx.beginPath(); ctx.arc(p.x, p.y, busy ? 5.2 : 4.2, 0, Math.PI * 2); ctx.fill();

    // Load ring indicator for busy riders
    if (busy && !offline) {
      ctx.fillStyle = '#fff';
      ctx.font = '600 9px JetBrains Mono, monospace';
      ctx.fillText(`${rd.active_orders}/${rd.capacity}`, p.x + 8, p.y + 3);
    }

    state.mapPoints.push({
      x: p.x,
      y: p.y,
      r: 10,
      label: `${rd.name} (${rd.status})`,
      sub: `Load ${rd.active_orders}/${rd.capacity} · ${Math.round((rd.speed_mps || 0) * 3.6)} km/h`,
    });
  }

  // Subtle city center watermark
  ctx.fillStyle = 'rgba(255,255,255,0.16)';
  ctx.font = '600 10px Inter, sans-serif';
  ctx.fillText('INDIRANAGAR / KORAMANGALA LIVE ZONE', 14, 22);
}

function animateMap() {
  renderCityMap();
  requestAnimationFrame(animateMap);
}

// ==========================================
// One-Click Live Demo Wave (exercises REAL APIs!)
// ==========================================
async function runLiveDemoWave() {
  if (state.simRunning || !state.overview) return;
  state.simRunning = true;
  const btn = $('btnSimulateWave');
  btn.disabled = true;
  btn.textContent = 'Running Live Wave…';

  try {
    const ov = state.overview;
    // Create 6 fresh orders using real endpoints (POST /api/orders -> HMAC Webhook -> ACCEPTED -> READY)
    const demoActors = await api('/api/eval/actors', {
      method: 'POST',
      body: { riders: 0, restaurants: 0, customers: 2, near: ov.city_center },
      token: null,
    });
    const custToken = demoActors.data.customers[0].token;

    const restChoices = ov.restaurants;
    const createdOrders = [];
    for (let i = 0; i < 6; i += 1) {
      const rest = restChoices[i % restChoices.length];
      // Cluster first two near each other to demonstrate 2-order batching!
      const dropLat = rest.lat + (i < 2 ? 0.011 : (Math.random() - 0.5) * 0.025);
      const dropLng = rest.lng + (i < 2 ? 0.012 : (Math.random() - 0.5) * 0.028);

      const { data: order } = await api('/api/orders', {
        method: 'POST',
        token: custToken,
        headers: { 'Idempotency-Key': `demo_wave_${Date.now()}_${i}` },
        body: {
          restaurant_id: rest.id,
          items: [{ name: i % 2 === 0 ? 'Butter Chicken Combo' : 'Smoked Paneer Bowl', qty: 1, price: 290 + i * 25 }],
          dropoff: { lat: dropLat, lng: dropLng },
        },
      });
      createdOrders.push(order);

      // Fire REAL signed HMAC-SHA256 webhook
      await api(`/api/demo/pay/${order.id}`, { method: 'POST', body: {} });
      await api(`/api/orders/${order.id}/status`, { method: 'POST', body: { status: 'ACCEPTED' } });
      await api(`/api/orders/${order.id}/status`, { method: 'POST', body: { status: 'READY' } });
    }

    toast('6 orders paid via HMAC webhook & enqueued for async dispatch!');

    // Wait briefly for async dispatch worker to create offers, then have riders accept & move!
    await new Promise((r) => setTimeout(r, 700));
    await refreshOverview();

    const riderIds = state.overview.riders.map((r) => r.id);
    const activeSet = new Set(createdOrders.map((o) => o.id));

    // Accept pending offers for our wave
    for (const rid of riderIds) {
      try {
        const { data: offersRes } = await api(`/api/riders/${rid}/offers`);
        for (const off of offersRes.offers || []) {
          if (activeSet.has(off.order_id)) {
            await api(`/api/riders/${rid}/offers/${off.offer_id}/accept`, { method: 'POST', body: {} });
          }
        }
      } catch { /* race lost cleanly */ }
    }

    await refreshOverview();
    if (createdOrders[0]) {
      state.selectedOrderId = createdOrders[0].id;
      subscribeOrderTracking(state.selectedOrderId);
    }

    // Drive smooth live GPS pings for assigned riders moving toward pickup -> dropoff
    const steps = 14;
    for (let step = 1; step <= steps; step += 1) {
      await new Promise((r) => setTimeout(r, 900));
      const { data: latest } = await api('/api/ops/overview');
      const waveOrders = latest.orders.filter((o) => activeSet.has(o.id) && o.assigned_rider_id && !['DELIVERED', 'CANCELLED'].includes(o.status));
      if (waveOrders.length === 0) break;

      for (const o of waveOrders) {
        const target = o.status === 'PICKED_UP' ? o.dropoff : o.pickup;
        const currLat = o.rider_location?.lat ?? o.pickup.lat - 0.008;
        const currLng = o.rider_location?.lng ?? o.pickup.lng - 0.008;
        const nextLat = currLat + (target.lat - currLat) * 0.42;
        const nextLng = currLng + (target.lng - currLng) * 0.42;

        await api(`/api/riders/${o.assigned_rider_id}/location`, {
          method: 'POST',
          body: { lat: nextLat, lng: nextLng, speed_mps: 9.2 },
        });

        const dist = Math.hypot(target.lat - nextLat, target.lng - nextLng);
        if (o.status === 'READY' && (dist < 0.0025 || step >= 5)) {
          await api(`/api/orders/${o.id}/status`, { method: 'POST', body: { status: 'PICKED_UP' } });
        } else if (o.status === 'PICKED_UP' && dist < 0.002) {
          await api(`/api/orders/${o.id}/status`, { method: 'POST', body: { status: 'DELIVERED' } });
        }
      }
      refreshDelays();
    }

    toast('Live demo wave completed — check 0 double assignments & 0 capacity violations!');
  } catch (err) {
    toast('Demo wave error: ' + err.message, 'err');
  } finally {
    state.simRunning = false;
    btn.disabled = false;
    btn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg> Run Live Demo Wave`;
  }
}

// ==========================================
// UI Event Bindings
// ==========================================
function switchTab(name) {
  document.querySelectorAll('.nav-tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${name}`));
  if (name === 'track' && state.selectedOrderId) subscribeOrderTracking(state.selectedOrderId);
  if (name === 'rider') loadRiderOffers();
}

function resetIdempotencyKey() {
  $('orderIdempotencyKey').value = `idem_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`;
}

document.querySelectorAll('.nav-tab').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});

$('btnSimulateWave').addEventListener('click', runLiveDemoWave);
$('btnClearFeed').addEventListener('click', () => { state.feedItems = []; renderFeed(); });
$('opsStatusFilter').addEventListener('change', renderOrdersTable);
$('btnRefreshDelays').addEventListener('click', refreshDelays);
$('btnNewIdempKey').addEventListener('click', resetIdempotencyKey);

$('trackOrderSelect').addEventListener('change', (e) => {
  state.selectedOrderId = e.target.value;
  subscribeOrderTracking(state.selectedOrderId);
});

$('riderSelect').addEventListener('change', (e) => {
  state.selectedRiderId = e.target.value;
  renderRiderConsole();
});

$('createOrderForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const resultBox = $('createOrderResult');
  try {
    const { data, headers, status } = await api('/api/orders', {
      method: 'POST',
      headers: { 'Idempotency-Key': $('orderIdempotencyKey').value.trim() },
      body: {
        customer_id: state.sampleCustomerId,
        restaurant_id: $('orderRestaurant').value,
        items: [{ name: $('orderItemName').value, qty: 1, price: Number($('orderItemPrice').value) }],
      },
    });
    const replayed = headers.get('Idempotency-Replayed') === 'true';
    resultBox.classList.remove('hidden');
    resultBox.textContent =
      `HTTP ${status} ${replayed ? '(IDEMPOTENT REPLAY — NO DUPLICATE CREATED!)' : '(CREATED)'}\n` +
      JSON.stringify({ id: data.id, status: data.status, total: data.total, payment_status: data.payment_status }, null, 2);
    toast(replayed ? 'Idempotency replay returned identical order!' : `Order ${data.id} placed!`);
    refreshOverview();
  } catch (err) {
    resultBox.classList.remove('hidden');
    resultBox.textContent = JSON.stringify(err.data || { error: err.message }, null, 2);
    toast(err.message, 'err');
  }
});

function formatAiText(text) {
  const escaped = String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  return escaped
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\n/g, '<br>');
}

function appendAiBotMessage({ answer, delayCategory, isDelayed, groundedStatus, completedStages, toolCalls }) {
  const chat = $('chatMessages');
  const stagesText = Array.isArray(completedStages) && completedStages.length
    ? completedStages.join(' → ')
    : '';
  const bMsg = document.createElement('div');
  bMsg.className = 'msg msg-bot';
  bMsg.innerHTML = `
    <div class="msg-text">${formatAiText(answer)}</div>
    ${delayCategory ? `<div style="margin-top:6px;display:flex;flex-wrap:wrap;gap:5px;align-items:center;">
      <span class="badge ${isDelayed ? 'badge-amber' : 'badge-green'}">${delayCategory}</span>
      <span class="badge badge-cyan">Tool Grounded</span>
      ${groundedStatus ? `<span class="mono" style="font-size:11px;color:var(--muted);">status=${groundedStatus}</span>` : ''}
    </div>` : ''}
    ${stagesText ? `<div class="mono" style="margin-top:5px;font-size:10.5px;color:var(--muted);">Completed: ${stagesText}</div>` : ''}
    <details class="tool-trace">
      <summary>Inspect ${(toolCalls || []).length} live tool calls</summary>
      <pre style="margin:6px 0 0;overflow-x:auto;">${JSON.stringify(toolCalls || [], null, 2)}</pre>
    </details>`;
  chat.appendChild(bMsg);
  chat.scrollTop = chat.scrollHeight;
}

async function loadSupportHistory(orderId) {
  const chat = $('chatMessages');
  const badge = $('aiOrderBadge');
  if (badge) badge.textContent = orderId || 'No order';
  chat.innerHTML = '';

  if (!orderId) {
    chat.innerHTML = `<div class="msg msg-bot"><div class="msg-text">Select an order to view or ask its support history.</div></div>`;
    return;
  }

  try {
    const { data } = await api(`/api/support/history/${encodeURIComponent(orderId)}`);
    // Guard against stale async response if user clicked another order mid-fetch
    if (state.selectedOrderId !== orderId) return;

    const messages = data.messages || [];
    if (messages.length === 0) {
      chat.innerHTML = `<div class="msg msg-bot"><div class="msg-text">Support assistant ready for <strong>${orderId}</strong>. Ask "Where is my order?" or "Why is it late?" — responses are saved per order.</div></div>`;
      return;
    }

    for (const m of messages) {
      const uMsg = document.createElement('div');
      uMsg.className = 'msg msg-user';
      uMsg.textContent = m.question;
      chat.appendChild(uMsg);

      const orderStatusTool = (m.tool_calls || []).find((t) => t.tool === 'get_order_status')?.output;
      const delayTool = (m.tool_calls || []).find((t) => t.tool === 'classify_delay_reason')?.output;
      appendAiBotMessage({
        answer: m.answer,
        delayCategory: m.delay_category || delayTool?.category,
        isDelayed: Boolean(delayTool?.is_delayed),
        groundedStatus: orderStatusTool?.status || null,
        completedStages: orderStatusTool?.completed_stages || [],
        toolCalls: m.tool_calls || [],
      });
    }
  } catch {
    if (state.selectedOrderId === orderId) {
      chat.innerHTML = `<div class="msg msg-bot"><div class="msg-text">Support assistant ready for <strong>${orderId}</strong>.</div></div>`;
    }
  }
}

// AI Support Chat
async function sendAiQuestion(question) {
  const orderId = state.selectedOrderId;
  const chat = $('chatMessages');
  const emptyPrompt = chat.querySelector('.msg-bot:only-child');
  if (emptyPrompt && emptyPrompt.textContent.includes('Support assistant ready for')) {
    chat.innerHTML = '';
  }
  const uMsg = document.createElement('div');
  uMsg.className = 'msg msg-user';
  uMsg.textContent = question;
  chat.appendChild(uMsg);
  chat.scrollTop = chat.scrollHeight;

  try {
    const { data } = await api('/api/support/ask', {
      method: 'POST',
      body: { order_id: orderId, question },
    });
    appendAiBotMessage({
      answer: data.answer,
      delayCategory: data.delay_classification?.category,
      isDelayed: data.delay_classification?.is_delayed,
      groundedStatus: data.grounded_status ?? 'NOT_FOUND',
      completedStages: data.completed_stages,
      toolCalls: data.tool_calls,
    });
  } catch (err) {
    const bMsg = document.createElement('div');
    bMsg.className = 'msg msg-bot';
    bMsg.textContent = 'Error: ' + err.message;
    chat.appendChild(bMsg);
  }
}

$('chatForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const q = $('chatInput').value.trim();
  if (!q) return;
  $('chatInput').value = '';
  sendAiQuestion(q);
});

document.querySelectorAll('.chip[data-q]').forEach((chip) => {
  chip.addEventListener('click', () => sendAiQuestion(chip.dataset.q));
});

// Canvas Hover Tooltip
$('cityMap').addEventListener('mousemove', (e) => {
  const rect = e.target.getBoundingClientRect();
  const mx = e.clientX - rect.left;
  const my = e.clientY - rect.top;
  const tip = $('mapTooltip');
  const hit = state.mapPoints.find((pt) => Math.hypot(pt.x - mx, pt.y - my) <= pt.r);
  if (!hit) {
    tip.classList.add('hidden');
    return;
  }
  tip.classList.remove('hidden');
  tip.style.left = `${Math.min(rect.width - 210, mx + 14)}px`;
  tip.style.top = `${Math.max(8, my - 10)}px`;
  tip.innerHTML = `<strong>${hit.label}</strong><div style="color:var(--muted);margin-top:2px;">${hit.sub}</div>`;
});
$('cityMap').addEventListener('mouseleave', () => $('mapTooltip').classList.add('hidden'));

bootstrap();
animateMap();
setInterval(() => {
  if (state.overview) refreshOverview();
}, 4000);
