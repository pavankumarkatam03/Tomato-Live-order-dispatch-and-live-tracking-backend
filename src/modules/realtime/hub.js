/**
 * In-process Realtime Pub/Sub Hub.
 * Fans out order-scoped and global ops events to both SSE and WebSocket subscribers.
 */
export function createRealtimeHub() {
  /** @type {Map<string, Set<(event: string, data: any) => void>>} */
  const orderChannels = new Map();
  /** @type {Set<(event: string, data: any) => void>} */
  const opsChannel = new Set();

  function subscribeOrder(orderId, listener) {
    let set = orderChannels.get(orderId);
    if (!set) {
      set = new Set();
      orderChannels.set(orderId, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) orderChannels.delete(orderId);
    };
  }

  function subscribeOps(listener) {
    opsChannel.add(listener);
    return () => {
      opsChannel.delete(listener);
    };
  }

  function publishOrder(orderId, event, data) {
    const set = orderChannels.get(orderId);
    if (!set) return;
    for (const listener of set) {
      try {
        listener(event, data);
      } catch {
        // Ignore broken client listeners
      }
    }
  }

  function publishOps(event, data) {
    for (const listener of opsChannel) {
      try {
        listener(event, data);
      } catch {
        // Ignore broken client listeners
      }
    }
  }

  function getStats() {
    let orderSubscribers = 0;
    for (const set of orderChannels.values()) orderSubscribers += set.size;
    return {
      order_channels: orderChannels.size,
      order_subscribers: orderSubscribers,
      ops_subscribers: opsChannel.size,
    };
  }

  return {
    subscribeOrder,
    subscribeOps,
    publishOrder,
    publishOps,
    getStats,
  };
}
