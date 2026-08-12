// Server-sent events, used to push new posts, comments and messages to the
// people who can already see them. This is a delivery mechanism, not a ranking
// one: everything that arrives here is appended in the order it happened.

const streams = new Map(); // userId -> Set<res>

export function subscribe(userId, res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.write('retry: 3000\n\n');

  let set = streams.get(userId);
  if (!set) {
    set = new Set();
    streams.set(userId, set);
  }
  set.add(res);

  const heartbeat = setInterval(() => {
    res.write(': keep-alive\n\n');
  }, 25_000);

  const cleanup = () => {
    clearInterval(heartbeat);
    const current = streams.get(userId);
    if (!current) return;
    current.delete(res);
    if (current.size === 0) streams.delete(userId);
  };

  res.on('close', cleanup);
  res.on('error', cleanup);
}

export function publish(userIds, type, data) {
  const payload = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const userId of new Set(userIds)) {
    const set = streams.get(userId);
    if (!set) continue;
    for (const res of set) {
      try {
        res.write(payload);
      } catch {
        set.delete(res);
      }
    }
  }
}

export function connectionCount() {
  let total = 0;
  for (const set of streams.values()) total += set.size;
  return total;
}

export function closeAll() {
  for (const set of streams.values()) {
    for (const res of set) {
      try {
        res.end();
      } catch {
        /* already gone */
      }
    }
  }
  streams.clear();
}
