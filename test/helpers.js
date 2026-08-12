process.env.DATABASE_PATH = ':memory:';
process.env.IP_HASH_SECRET = 'test-secret-not-for-production';
process.env.AI_FILTER_ENABLED = process.env.AI_FILTER_ENABLED ?? 'true';
process.env.RL_WRITE = '10000';
process.env.RL_READ = '10000';
process.env.RL_AUTH = '10000';

const { open, setDb } = await import('../src/db.js');
const { createApp } = await import('../src/server.js');
const { reset: resetRateLimits } = await import('../src/ratelimit.js');
const { closeAll } = await import('../src/events.js');

/** Boot an isolated app on an ephemeral port with a fresh in-memory database. */
export async function startTestServer() {
  setDb(open(':memory:'));
  resetRateLimits();
  const server = createApp();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port,
    base: `http://127.0.0.1:${port}`,
    async close() {
      closeAll();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** A cookie-jar-carrying client for one signed-in person. */
export function client(base) {
  let cookie = '';
  return {
    get cookie() {
      return cookie;
    },
    async request(path, { method = 'GET', body } = {}) {
      const res = await fetch(base + path, {
        method,
        headers: {
          ...(body ? { 'content-type': 'application/json' } : {}),
          ...(cookie ? { cookie } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      const setCookie = res.headers.get('set-cookie');
      if (setCookie) cookie = setCookie.split(';')[0];
      const text = await res.text();
      let payload = {};
      if (text) {
        try {
          payload = JSON.parse(text);
        } catch {
          payload = { raw: text };
        }
      }
      return { status: res.status, body: payload };
    },
    get(path) {
      return this.request(path);
    },
    post(path, body) {
      return this.request(path, { method: 'POST', body });
    },
    patch(path, body) {
      return this.request(path, { method: 'PATCH', body });
    },
    del(path) {
      return this.request(path, { method: 'DELETE' });
    },
  };
}

export async function signUp(base, handle, displayName = handle) {
  const c = client(base);
  const res = await c.post('/api/auth/register', {
    handle,
    displayName,
    password: 'correct horse battery staple',
  });
  if (res.status !== 200) throw new Error(`register failed: ${JSON.stringify(res.body)}`);
  return c;
}

/** Make two accounts friends by going through the real request/accept flow. */
export async function befriend(a, b, bHandle) {
  await a.post('/api/friends/requests', { handle: bHandle });
  const inbox = await b.get('/api/friends/requests');
  const request = inbox.body.incoming[0];
  await b.post(`/api/friends/requests/${request.id}/accept`);
}

export function promote(handle, role = 'moderator') {
  return import('../src/db.js').then(({ run }) =>
    run('UPDATE users SET role = ? WHERE handle = ?', role, handle),
  );
}
