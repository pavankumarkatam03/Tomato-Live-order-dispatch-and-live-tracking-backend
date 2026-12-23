function writeSseEvent(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export function streamOrderTracking({ req, res, order, hub }) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    'Access-Control-Allow-Origin': '*',
  });
  res.flushHeaders?.();

  // Immediately push full snapshot so client renders instantly
  writeSseEvent(res, 'snapshot', order);

  const unsubscribe = hub.subscribeOrder(order.id, (event, data) => {
    try {
      writeSseEvent(res, event, data);
    } catch {
      cleanup();
    }
  });

  const heartbeat = setInterval(() => {
    try {
      res.write(`: heartbeat ${Date.now()}\n\n`);
    } catch {
      cleanup();
    }
  }, 15000);
  heartbeat.unref?.();

  let cleaned = false;
  function cleanup() {
    if (cleaned) return;
    cleaned = true;
    clearInterval(heartbeat);
    unsubscribe();
    try {
      res.end();
    } catch {
      // Ignore already ended
    }
  }

  req.on('close', cleanup);
  req.on('aborted', cleanup);
}

export function streamOpsEvents({ req, res, initialSnapshot, hub }) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    'Access-Control-Allow-Origin': '*',
  });
  res.flushHeaders?.();

  writeSseEvent(res, 'snapshot', initialSnapshot);

  const unsubscribe = hub.subscribeOps((event, data) => {
    try {
      writeSseEvent(res, event, data);
    } catch {
      cleanup();
    }
  });

  const heartbeat = setInterval(() => {
    try {
      res.write(`: heartbeat ${Date.now()}\n\n`);
    } catch {
      cleanup();
    }
  }, 15000);
  heartbeat.unref?.();

  let cleaned = false;
  function cleanup() {
    if (cleaned) return;
    cleaned = true;
    clearInterval(heartbeat);
    unsubscribe();
    try {
      res.end();
    } catch {
      // Ignore
    }
  }

  req.on('close', cleanup);
  req.on('aborted', cleanup);
}
