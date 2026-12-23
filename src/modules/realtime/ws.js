import crypto from 'node:crypto';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeFrame(payloadText, opcode = 0x1) {
  const payload = Buffer.from(payloadText, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function decodeFrames(buffer) {
  const messages = [];
  let offset = 0;

  while (offset + 2 <= buffer.length) {
    const byte1 = buffer[offset];
    const byte2 = buffer[offset + 1];
    const opcode = byte1 & 0x0f;
    const masked = (byte2 & 0x80) !== 0;
    let payloadLen = byte2 & 0x7f;
    let headerLen = 2;

    if (payloadLen === 126) {
      if (offset + 4 > buffer.length) break;
      payloadLen = buffer.readUInt16BE(offset + 2);
      headerLen = 4;
    } else if (payloadLen === 127) {
      if (offset + 10 > buffer.length) break;
      payloadLen = Number(buffer.readBigUInt64BE(offset + 2));
      headerLen = 10;
    }

    const maskLen = masked ? 4 : 0;
    if (offset + headerLen + maskLen + payloadLen > buffer.length) break;

    const payloadStart = offset + headerLen + maskLen;
    const data = Buffer.from(buffer.subarray(payloadStart, payloadStart + payloadLen));

    if (masked) {
      const mask = buffer.subarray(offset + headerLen, offset + headerLen + 4);
      for (let i = 0; i < data.length; i += 1) {
        data[i] ^= mask[i % 4];
      }
    }

    messages.push({ opcode, text: data.toString('utf8') });
    offset = payloadStart + payloadLen;
  }

  return { messages, rest: buffer.subarray(offset) };
}

/**
 * Zero-dependency RFC 6455 WebSocket server mounted at `/ws`.
 * Query params:
 *   - `/ws?channel=order&order_id=<id>&token=<jwt>`
 *   - `/ws?channel=ops`
 * Also supports JSON commands from client: `{ "type": "subscribe_order", "order_id": "..." }`
 */
export function attachWebSocketServer({ server, hub, ordersService, authService }) {
  const clients = new Set();

  server.on('upgrade', (req, socket) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (url.pathname !== '/ws') {
      socket.destroy();
      return;
    }

    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    const acceptKey = crypto
      .createHash('sha1')
      .update(key + WS_GUID)
      .digest('base64');

    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${acceptKey}`,
        '\r\n',
      ].join('\r\n'),
    );

    const sendJson = (event, data) => {
      if (socket.destroyed) return;
      try {
        socket.write(encodeFrame(JSON.stringify({ event, data, ts: Date.now() })));
      } catch {
        cleanup();
      }
    };

    const unsubscribers = [];
    clients.add(socket);

    const cleanup = () => {
      clients.delete(socket);
      while (unsubscribers.length) {
        const fn = unsubscribers.pop();
        fn();
      }
      if (!socket.destroyed) socket.destroy();
    };

    const channel = url.searchParams.get('channel') || 'ops';
    const orderId = url.searchParams.get('order_id');
    const token = url.searchParams.get('token');

    let actor = null;
    if (token) {
      try {
        actor = authService.authenticate({ headers: { authorization: `Bearer ${token}` } }, url, {
          required: false,
        });
      } catch {
        actor = null;
      }
    }

    if (channel === 'order' && orderId) {
      try {
        const order = ordersService.getOrderById(orderId, actor, { bypassAuth: !actor });
        sendJson('snapshot', order);
        unsubscribers.push(hub.subscribeOrder(orderId, (ev, data) => sendJson(ev, data)));
      } catch (err) {
        sendJson('error', { code: err.code || 'NOT_FOUND', message: err.message });
      }
    } else if (channel === 'ops') {
      sendJson('connected', { channel: 'ops' });
      unsubscribers.push(hub.subscribeOps((ev, data) => sendJson(ev, data)));
    }

    let remainder = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      const merged = Buffer.concat([remainder, chunk]);
      const { messages, rest } = decodeFrames(merged);
      remainder = rest;

      for (const msg of messages) {
        if (msg.opcode === 0x8) {
          cleanup();
          return;
        }
        if (msg.opcode === 0x9) {
          socket.write(encodeFrame(msg.text, 0xa)); // Pong
          continue;
        }
        if (msg.opcode === 0x1) {
          try {
            const parsed = JSON.parse(msg.text);
            if (parsed.type === 'subscribe_order' && parsed.order_id) {
              const order = ordersService.getOrderById(parsed.order_id, actor, { bypassAuth: !actor });
              sendJson('snapshot', order);
              unsubscribers.push(
                hub.subscribeOrder(parsed.order_id, (ev, data) => sendJson(ev, data)),
              );
            } else if (parsed.type === 'ping') {
              sendJson('pong', { ts: Date.now() });
            }
          } catch {
            sendJson('error', { code: 'INVALID_MESSAGE', message: 'Expected valid JSON message' });
          }
        }
      }
    });

    socket.on('close', cleanup);
    socket.on('error', cleanup);
  });

  return {
    closeAll() {
      for (const sock of clients) {
        try {
          sock.destroy();
        } catch {
          // Ignore
        }
      }
      clients.clear();
    },
  };
}
