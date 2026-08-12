import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import config from './config.js';
import { currentUser, clientIp } from './auth.js';
import { getDb } from './db.js';
import { closeAll } from './events.js';
import { notFound, readJsonBody, sendError, sendJson, serveStatic } from './http.js';
import { buildRouter } from './routes/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(here, '..', 'public');

export function createApp({ publicDir = PUBLIC_DIR } = {}) {
  const router = buildRouter();

  return createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);

    // No third-party anything, so the policy can be this strict. It also means
    // no analytics script, no ad tag, and no tracking pixel can be added
    // without someone deliberately loosening this line.
    res.setHeader(
      'content-security-policy',
      "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; " +
        "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('x-frame-options', 'DENY');
    res.setHeader('permissions-policy', 'geolocation=(), camera=(), microphone=(), interest-cohort=()');

    if (!url.pathname.startsWith('/api/')) {
      serveStatic(publicDir, url.pathname, res);
      return;
    }

    try {
      const matched = router.match(req.method, url.pathname);
      if (!matched) throw notFound('No such endpoint');

      const ctx = {
        req,
        res,
        params: matched.params,
        query: url.searchParams,
        body: await readJsonBody(req),
        user: currentUser(req),
        ip: clientIp(req),
        handled: false,
      };

      let payload;
      for (const handler of matched.route.handlers) {
        payload = await handler(ctx);
        if (ctx.handled) return;
      }
      sendJson(res, payload?.status ?? 200, payload ?? { ok: true });
    } catch (err) {
      if (res.headersSent) {
        res.end();
        return;
      }
      sendError(res, err);
    }
  });
}

export function start() {
  getDb();
  const server = createApp();
  server.listen(config.port, config.host, () => {
    console.log(`PlainSquare listening on http://${config.host}:${config.port}`);
    console.log(`  feed order:    ${config.feedOrder}-first, strictly chronological`);
    console.log(
      `  AI filter:     ${
        config.moderation.enabled
          ? config.moderation.apiKey
            ? `on (${config.moderation.model})`
            : 'heuristics only (set ANTHROPIC_API_KEY for the model pass)'
          : 'off'
      }`,
    );
    console.log(
      `  bot detection: ${
        config.botDetection.enabled
          ? `on (review at ${config.botDetection.reviewThreshold})`
          : 'off'
      }`,
    );
  });

  const shutdown = () => {
    closeAll();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  return server;
}

if (import.meta.url === `file://${process.argv[1]}`) start();
