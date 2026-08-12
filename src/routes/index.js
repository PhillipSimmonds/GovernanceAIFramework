import { Router } from '../http.js';
import { requireUser } from '../auth.js';
import { subscribe } from '../events.js';
import registerAuth from './auth.js';
import registerUsers from './users.js';
import registerFriends from './friends.js';
import registerPosts from './posts.js';
import registerChat from './chat.js';
import registerModeration from './moderation.js';

export function buildRouter() {
  const router = new Router();

  router.get('/api/health', async () => ({ ok: true }));

  registerAuth(router);
  registerUsers(router);
  registerFriends(router);
  registerPosts(router);
  registerChat(router);
  registerModeration(router);

  // Live updates: new posts from friends, comments on posts you can see, and
  // direct messages. Push only — the stream never asks the client anything.
  router.get('/api/events', async (ctx) => {
    const user = requireUser(ctx);
    subscribe(user.id, ctx.res);
    ctx.handled = true;
  });

  return router;
}
