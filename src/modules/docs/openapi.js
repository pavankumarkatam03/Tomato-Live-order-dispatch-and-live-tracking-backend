export function buildOpenApiSpec(serverUrl = '') {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Tomato Live — Dispatch & Live Tracking API',
      version: '1.0.0',
      description:
        'High-concurrency order dispatch, geospatial rider tracking (O(1) spatial grid + 60s offline sweep), race-safe atomic assignment, signed payment webhooks, SSE & WebSocket realtime streaming, and tool-grounded AI support.',
    },
    servers: serverUrl ? [{ url: serverUrl }] : [{ url: 'http://localhost:3000' }],
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
      },
      schemas: {
        ErrorResponse: {
          type: 'object',
          properties: {
            error: {
              type: 'object',
              properties: {
                code: { type: 'string' },
                message: { type: 'string' },
                details: { type: 'object' },
                request_id: { type: 'string' },
              },
            },
          },
        },
        Order: {
          type: 'object',
          required: ['id', 'status', 'total'],
          properties: {
            id: { type: 'string', example: 'ord_a1b2c3d4e5f6' },
            status: {
              type: 'string',
              enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
            },
            total: { type: 'number', example: 385 },
            payment_status: { type: 'string', enum: ['PENDING', 'SUCCEEDED', 'FAILED', 'REFUNDED'] },
            surge_multiplier: { type: 'number', example: 1.0 },
            batch_id: { type: ['string', 'null'] },
            assigned_rider_id: { type: ['string', 'null'] },
            eta_seconds: { type: ['integer', 'null'] },
            pickup: { type: 'object', properties: { lat: { type: 'number' }, lng: { type: 'number' } } },
            dropoff: { type: 'object', properties: { lat: { type: 'number' }, lng: { type: 'number' } } },
          },
        },
      },
    },
    paths: {
      '/health': {
        get: {
          tags: ['System'],
          summary: 'Health check and subsystem stats',
          responses: { '200': { description: 'Service healthy' } },
        },
      },
      '/api/eval/actors': {
        post: {
          tags: ['Eval Hooks'],
          summary: 'Create riders, restaurants, and customers near a coordinate (env ENABLE_EVAL_HOOKS=true)',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    riders: { type: 'integer', example: 5 },
                    restaurants: { type: 'integer', example: 2 },
                    customers: { type: 'integer', example: 3 },
                    rider_capacity: { type: 'integer', example: 2 },
                    near: {
                      type: 'object',
                      properties: { lat: { type: 'number', example: 12.9716 }, lng: { type: 'number', example: 77.5946 } },
                    },
                  },
                },
              },
            },
          },
          responses: { '201': { description: 'Actors created with signed JWTs' } },
        },
      },
      '/api/auth/register': {
        post: {
          tags: ['Auth'],
          summary: 'Register customer, restaurant, rider, or admin',
          responses: { '201': { description: 'User created with JWT token' } },
        },
      },
      '/api/auth/login': {
        post: {
          tags: ['Auth'],
          summary: 'Login and obtain JWT token',
          responses: { '200': { description: 'Authenticated with JWT token' } },
        },
      },
      '/api/auth/me': {
        get: {
          tags: ['Auth'],
          summary: 'Get authenticated actor profile and role',
          security: [{ bearerAuth: [] }],
          responses: { '200': { description: 'Current user/actor' }, '401': { description: 'Unauthorized' } },
        },
      },
      '/api/orders': {
        post: {
          tags: ['Orders'],
          summary: 'Create a new order idempotently',
          security: [{ bearerAuth: [] }],
          parameters: [
            { name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string' } },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['restaurant_id'],
                  properties: {
                    restaurant_id: { type: 'string' },
                    items: { type: 'array', items: { type: 'object' } },
                    total: { type: 'number' },
                    dropoff: { type: 'object', properties: { lat: { type: 'number' }, lng: { type: 'number' } } },
                  },
                },
              },
            },
          },
          responses: {
            '201': { description: 'Order created' },
            '200': { description: 'Idempotent replay of existing order' },
            '409': { description: 'Idempotency key conflict with different payload' },
          },
        },
      },
      '/api/orders/{id}': {
        get: {
          tags: ['Orders'],
          summary: 'Get order details with timeline, rider location, and live ETA',
          security: [{ bearerAuth: [] }],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Order object' }, '404': { description: 'Order not found' } },
        },
      },
      '/api/orders/{id}/status': {
        post: {
          tags: ['Orders'],
          summary: 'Transition order through legal state machine (READY enqueues async dispatch)',
          security: [{ bearerAuth: [] }],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['status'],
                  properties: {
                    status: { type: 'string', enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] },
                    reason: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: {
            '200': { description: 'Order transitioned' },
            '409': { description: 'Illegal transition or payment required' },
          },
        },
      },
      '/api/orders/{id}/track': {
        get: {
          tags: ['Realtime'],
          summary: 'Server-Sent Events (SSE) live tracking stream with location & ETA updates',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'token', in: 'query', required: false, schema: { type: 'string' } },
          ],
          responses: { '200': { description: 'text/event-stream SSE feed' } },
        },
      },
      '/api/riders/{id}/location': {
        post: {
          tags: ['Riders'],
          summary: 'Ingest high-frequency rider GPS ping (every 5s); silent >60s marks offline',
          security: [{ bearerAuth: [] }],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['lat', 'lng'],
                  properties: {
                    lat: { type: 'number' },
                    lng: { type: 'number' },
                    heading: { type: 'number' },
                    speed_mps: { type: 'number' },
                  },
                },
              },
            },
          },
          responses: { '200': { description: 'Location ingested' } },
        },
      },
      '/api/riders/nearby': {
        get: {
          tags: ['Riders'],
          summary: 'Query online riders within radiusKm sorted by distance',
          security: [{ bearerAuth: [] }],
          parameters: [
            { name: 'lat', in: 'query', required: false, schema: { type: 'number' } },
            { name: 'lng', in: 'query', required: false, schema: { type: 'number' } },
            { name: 'radius_km', in: 'query', required: false, schema: { type: 'number' } },
          ],
          responses: { '200': { description: 'Nearby online riders' } },
        },
      },
      '/api/riders/{id}/offers': {
        get: {
          tags: ['Dispatch'],
          summary: 'List active dispatch offers for a rider',
          security: [{ bearerAuth: [] }],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: '{ offers: [{ offer_id, order_id, ... }] }' } },
        },
      },
      '/api/riders/{id}/offers/{offerId}/accept': {
        post: {
          tags: ['Dispatch'],
          summary: 'Atomically accept a dispatch offer (prevents double-assignment & capacity overflow)',
          security: [{ bearerAuth: [] }],
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'offerId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Offer accepted and order assigned' },
            '409': { description: 'Order already assigned or rider at capacity' },
            '410': { description: 'Offer expired after 30s timeout' },
          },
        },
      },
      '/api/riders/{id}/offers/{offerId}/reject': {
        post: {
          tags: ['Dispatch'],
          summary: 'Reject an offer and immediately re-dispatch to next nearest rider',
          security: [{ bearerAuth: [] }],
          responses: { '200': { description: 'Offer rejected and order re-queued' } },
        },
      },
      '/api/payments/webhook': {
        post: {
          tags: ['Payments'],
          summary: 'Signed HMAC-SHA256 payment webhook (header X-Signature: t=<unix>,v1=<hex>)',
          parameters: [{ name: 'X-Signature', in: 'header', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['id', 'type', 'data'],
                  properties: {
                    id: { type: 'string' },
                    type: { type: 'string', enum: ['payment.succeeded', 'payment.failed'] },
                    data: {
                      type: 'object',
                      properties: { order_id: { type: 'string' }, amount: { type: 'number' } },
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': { description: 'Webhook processed (or idempotent duplicate)' },
            '401': { description: 'Invalid or expired HMAC signature' },
          },
        },
      },
      '/api/support/ask': {
        post: {
          tags: ['AI Support'],
          summary: 'Grounded AI support assistant backed by live tool calls + delay classifier',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    order_id: { type: 'string' },
                    question: { type: 'string', example: 'Where is my order and why is it late?' },
                  },
                },
              },
            },
          },
          responses: { '200': { description: 'Grounded answer with tool_calls trace and delay_classification' } },
        },
      },
      '/api/support/history/{orderId}': {
        get: {
          tags: ['AI Support'],
          summary: 'Retrieve stored AI support conversation logs for a specific order',
          security: [{ bearerAuth: [] }],
          parameters: [{ name: 'orderId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Per-order support messages and tool call traces' },
            '404': { description: 'Order not found' },
          },
        },
      },
      '/api/ops/overview': {
        get: {
          tags: ['Ops'],
          summary: 'Full realtime operations snapshot (admin only)',
          security: [{ bearerAuth: [] }],
          responses: { '200': { description: 'Ops snapshot' }, '403': { description: 'Admin role required' } },
        },
      },
      '/api/ops/delays': {
        get: {
          tags: ['Ops'],
          summary: 'Classified delay reasons across all active orders (admin only)',
          security: [{ bearerAuth: [] }],
          responses: { '200': { description: 'Delay breakdown' }, '403': { description: 'Admin role required' } },
        },
      },
      '/api/ops/surge': {
        get: {
          tags: ['Ops'],
          summary: 'Live zone surge multipliers based on demand/supply ratio',
          security: [{ bearerAuth: [] }],
          responses: { '200': { description: 'Surge zones or point surge' } },
        },
      },
      '/api/ops/stream': {
        get: {
          tags: ['Realtime'],
          summary: 'SSE global operations stream (admin only)',
          security: [{ bearerAuth: [] }],
          responses: { '200': { description: 'text/event-stream feed' }, '403': { description: 'Admin role required' } },
        },
      },
    },
  };
}

export function renderDocsHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Tomato Live — API Docs (OpenAPI 3.1)</title>
  <style>
    :root { --bg: #0b0d10; --card: #12161c; --border: #232a35; --text: #eef1f5; --muted: #8b95a5; --accent: #ff4d5a; --green: #22c55e; --amber: #f59e0b; --blue: #38bdf8; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: var(--bg); color: var(--text); line-height: 1.5; }
    header { position: sticky; top: 0; background: rgba(11,13,16,0.92); backdrop-filter: blur(12px); border-bottom: 1px solid var(--border); padding: 16px 28px; display: flex; align-items: center; justify-content: space-between; z-index: 10; }
    .brand { display: flex; align-items: center; gap: 10px; font-weight: 700; font-size: 18px; }
    .dot { width: 10px; height: 10px; border-radius: 99px; background: var(--accent); box-shadow: 0 0 12px var(--accent); }
    .links a { color: var(--text); text-decoration: none; border: 1px solid var(--border); padding: 7px 14px; border-radius: 8px; font-size: 13px; margin-left: 8px; }
    .links a:hover { border-color: var(--accent); }
    main { max-width: 1040px; margin: 28px auto; padding: 0 24px 64px; }
    .hero { background: var(--card); border: 1px solid var(--border); border-radius: 14px; padding: 22px 24px; margin-bottom: 24px; }
    .hero h1 { margin: 0 0 6px; font-size: 24px; }
    .hero p { margin: 0; color: var(--muted); font-size: 14px; }
    .tag-group { margin-top: 26px; }
    .tag-group h2 { font-size: 13px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); margin-bottom: 10px; }
    .endpoint { background: var(--card); border: 1px solid var(--border); border-radius: 10px; margin-bottom: 10px; overflow: hidden; }
    .ep-head { display: flex; align-items: center; gap: 12px; padding: 12px 16px; cursor: pointer; }
    .ep-head:hover { background: rgba(255,255,255,0.02); }
    .method { font-family: "JetBrains Mono", monospace; font-size: 11px; font-weight: 700; padding: 4px 8px; border-radius: 6px; min-width: 58px; text-align: center; }
    .GET { background: rgba(56,189,248,0.14); color: var(--blue); }
    .POST { background: rgba(34,197,94,0.14); color: var(--green); }
    .path { font-family: "JetBrains Mono", monospace; font-size: 13px; font-weight: 600; }
    .summary { color: var(--muted); font-size: 13px; margin-left: auto; }
    .ep-body { display: none; border-top: 1px solid var(--border); padding: 14px 16px; font-size: 13px; color: #c7d0dc; }
    .endpoint.open .ep-body { display: block; }
    pre { background: #090b0e; border: 1px solid var(--border); border-radius: 8px; padding: 12px; overflow-x: auto; font-family: "JetBrains Mono", monospace; font-size: 12px; margin: 8px 0 0; }
    .try-row { display: flex; gap: 8px; margin-top: 10px; }
    button { background: var(--accent); color: #fff; border: none; border-radius: 7px; padding: 7px 14px; font-weight: 600; cursor: pointer; font-size: 12px; }
  </style>
</head>
<body>
  <header>
    <div class="brand"><span class="dot"></span> Tomato Live <span style="color:var(--muted);font-weight:400;">API Docs</span></div>
    <div class="links">
      <a href="/openapi.json" target="_blank">openapi.json</a>
      <a href="/">← Live Console</a>
    </div>
  </header>
  <main>
    <div class="hero">
      <h1>OpenAPI 3.1 Reference</h1>
      <p>Click any endpoint to inspect parameters, request schemas, and response codes. WebSocket realtime channel available at <code>ws://host/ws?channel=order&amp;order_id=&lt;id&gt;</code> or <code>/ws?channel=ops</code>.</p>
    </div>
    <div id="app">Loading spec...</div>
  </main>
  <script>
    fetch('/openapi.json').then(r => r.json()).then(spec => {
      const groups = {};
      for (const [path, methods] of Object.entries(spec.paths)) {
        for (const [method, info] of Object.entries(methods)) {
          const tag = (info.tags && info.tags[0]) || 'General';
          (groups[tag] ||= []).push({ path, method: method.toUpperCase(), info });
        }
      }
      const root = document.getElementById('app');
      root.innerHTML = '';
      for (const [tag, eps] of Object.entries(groups)) {
        const section = document.createElement('section');
        section.className = 'tag-group';
        section.innerHTML = '<h2>' + tag + '</h2>';
        for (const ep of eps) {
          const card = document.createElement('div');
          card.className = 'endpoint';
          const reqPreview = ep.info.requestBody ? JSON.stringify(ep.info.requestBody.content['application/json'].schema, null, 2) : null;
          const resPreview = JSON.stringify(ep.info.responses, null, 2);
          card.innerHTML = \`
            <div class="ep-head">
              <span class="method \${ep.method}">\${ep.method}</span>
              <span class="path">\${ep.path}</span>
              <span class="summary">\${ep.info.summary || ''}</span>
            </div>
            <div class="ep-body">
              \${ep.info.security ? '<div><strong>Auth:</strong> Bearer JWT</div>' : ''}
              \${ep.info.parameters ? '<div><strong>Parameters:</strong></div><pre>' + JSON.stringify(ep.info.parameters, null, 2) + '</pre>' : ''}
              \${reqPreview ? '<div style="margin-top:8px;"><strong>Request Body Schema:</strong></div><pre>' + reqPreview + '</pre>' : ''}
              <div style="margin-top:8px;"><strong>Responses:</strong></div><pre>' + resPreview + '</pre>
            </div>\`;
          card.querySelector('.ep-head').addEventListener('click', () => card.classList.toggle('open'));
          section.appendChild(card);
        }
        root.appendChild(section);
      }
    });
  </script>
</body>
</html>`;
}
