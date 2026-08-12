import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { befriend, client, signUp, startTestServer } from './helpers.js';

let server;
before(async () => {
  server = await startTestServer();
});
after(async () => {
  await server.close();
});

describe('accounts', () => {
  it('registers, signs in, and rejects a duplicate handle', async () => {
    const alice = await signUp(server.base, 'alice', 'Alice');
    const me = await alice.get('/api/me');
    assert.equal(me.status, 200);
    assert.equal(me.body.user.handle, 'alice');

    const dupe = await alice.post('/api/auth/register', {
      handle: 'alice',
      password: 'correct horse battery staple',
    });
    assert.equal(dupe.status, 409);
  });

  it('refuses a short password and a malformed handle', async () => {
    const c = client(server.base);
    const short = await c.post('/api/auth/register', { handle: 'shorty', password: 'abc' });
    assert.equal(short.status, 400);
    const bad = await c.post('/api/auth/register', {
      handle: 'Not A Handle!',
      password: 'correct horse battery staple',
    });
    assert.equal(bad.status, 400);
  });

  it('gives the same answer for a wrong password and an unknown handle', async () => {
    const c = client(server.base);
    const unknown = await c.post('/api/auth/login', { handle: 'nobody', password: 'whatever123' });
    const wrong = await c.post('/api/auth/login', { handle: 'alice', password: 'whatever123' });
    assert.equal(unknown.status, 401);
    assert.equal(wrong.status, 401);
    assert.equal(unknown.body.error, wrong.body.error);
  });

  it('requires a session for anything but health', async () => {
    const c = client(server.base);
    assert.equal((await c.get('/api/health')).status, 200);
    assert.equal((await c.get('/api/feed')).status, 401);
    assert.equal((await c.get('/api/friends')).status, 401);
  });
});

describe('friendship', () => {
  it('is mutual and requires acceptance', async () => {
    const bob = await signUp(server.base, 'bob', 'Bob');
    const cara = await signUp(server.base, 'cara', 'Cara');

    await bob.post('/api/friends/requests', { handle: 'cara' });
    assert.deepEqual((await bob.get('/api/friends')).body.friends, []);

    const inbox = await cara.get('/api/friends/requests');
    assert.equal(inbox.body.incoming.length, 1);
    assert.equal(inbox.body.incoming[0].user.handle, 'bob');

    await cara.post(`/api/friends/requests/${inbox.body.incoming[0].id}/accept`);
    assert.equal((await bob.get('/api/friends')).body.friends[0].handle, 'cara');
    assert.equal((await cara.get('/api/friends')).body.friends[0].handle, 'bob');
  });

  it('treats a reciprocal request as an acceptance', async () => {
    const dan = await signUp(server.base, 'dan');
    const eve = await signUp(server.base, 'eve');
    await dan.post('/api/friends/requests', { handle: 'eve' });
    const res = await eve.post('/api/friends/requests', { handle: 'dan' });
    assert.equal(res.body.autoAccepted, true);
    assert.equal((await eve.get('/api/friends')).body.friends[0].handle, 'dan');
  });

  it('lets either side end it', async () => {
    const finn = await signUp(server.base, 'finn');
    const gus = await signUp(server.base, 'gus');
    await befriend(finn, gus, 'gus');
    await gus.del('/api/friends/finn');
    assert.deepEqual((await finn.get('/api/friends')).body.friends, []);
  });
});

describe('the feed', () => {
  it('shows friends and yourself, and nobody else', async () => {
    const hana = await signUp(server.base, 'hana');
    const ivan = await signUp(server.base, 'ivan');
    const stranger = await signUp(server.base, 'stranger');

    await befriend(hana, ivan, 'ivan');
    await ivan.post('/api/posts', { body: 'a post from ivan' });
    await stranger.post('/api/posts', { body: 'a post from a stranger' });
    await hana.post('/api/posts', { body: 'a post from hana' });

    const feed = await hana.get('/api/feed');
    const bodies = feed.body.items.map((p) => p.body);
    assert.ok(bodies.includes('a post from ivan'));
    assert.ok(bodies.includes('a post from hana'));
    assert.ok(!bodies.includes('a post from a stranger'));
  });

  it('is in strict time order, both directions', async () => {
    const joan = await signUp(server.base, 'joan');
    for (const n of [1, 2, 3, 4, 5]) {
      await joan.post('/api/posts', { body: `post ${n}` });
    }

    const newest = await joan.get('/api/feed?order=newest');
    const newestTimes = newest.body.items.map((p) => p.createdAt);
    assert.deepEqual(newestTimes, [...newestTimes].sort((a, b) => b - a));

    const oldest = await joan.get('/api/feed?order=oldest');
    assert.equal(oldest.body.items[0].body, 'post 1');
    const oldestTimes = oldest.body.items.map((p) => p.createdAt);
    assert.deepEqual(oldestTimes, [...oldestTimes].sort((a, b) => a - b));
  });

  it('paginates by cursor without skipping or repeating a post', async () => {
    const kim = await signUp(server.base, 'kim');
    for (let n = 0; n < 12; n += 1) {
      await kim.post('/api/posts', { body: `entry ${n}` });
    }
    const seen = [];
    let cursor = null;
    for (let page = 0; page < 5; page += 1) {
      const query = new URLSearchParams({ limit: '5' });
      if (cursor) query.set('cursor', cursor);
      const res = await kim.get(`/api/feed?${query}`);
      seen.push(...res.body.items.map((p) => p.body));
      cursor = res.body.nextCursor;
      if (!cursor) break;
    }
    assert.equal(seen.length, 12);
    assert.equal(new Set(seen).size, 12);
  });

  it('never ranks: the order is the order of writing', async () => {
    const liu = await signUp(server.base, 'liu');
    const moss = await signUp(server.base, 'moss');
    await befriend(liu, moss, 'moss');

    await moss.post('/api/posts', { body: 'first' });
    const busy = await liu.post('/api/posts', { body: 'second, with lots of comments' });
    for (let n = 0; n < 5; n += 1) {
      await moss.post(`/api/posts/${busy.body.post.id}/comments`, { body: `comment ${n}` });
    }
    await moss.post('/api/posts', { body: 'third' });

    // The heavily-commented post sits where it was written, not at the top.
    const feed = await liu.get('/api/feed?order=oldest');
    assert.deepEqual(
      feed.body.items.map((p) => p.body),
      ['first', 'second, with lots of comments', 'third'],
    );
  });
});

describe('comments', () => {
  it('returns every comment, oldest first', async () => {
    const nia = await signUp(server.base, 'nia');
    const omar = await signUp(server.base, 'omar');
    await befriend(nia, omar, 'omar');

    const post = await nia.post('/api/posts', { body: 'thread starter' });
    const postId = post.body.post.id;
    for (const n of [1, 2, 3]) {
      await omar.post(`/api/posts/${postId}/comments`, { body: `reply ${n}` });
      await nia.post(`/api/posts/${postId}/comments`, { body: `answer ${n}` });
    }

    const res = await omar.get(`/api/posts/${postId}/comments`);
    assert.equal(res.body.items.length, 6);
    assert.deepEqual(
      res.body.items.map((c) => c.body),
      ['reply 1', 'answer 1', 'reply 2', 'answer 2', 'reply 3', 'answer 3'],
    );
    const times = res.body.items.map((c) => c.createdAt);
    assert.deepEqual(times, [...times].sort((a, b) => a - b));
  });

  it('hides the post, and its comments, from non-friends', async () => {
    const pia = await signUp(server.base, 'pia');
    const quinn = await signUp(server.base, 'quinn');
    const post = await pia.post('/api/posts', { body: 'friends only' });
    const res = await quinn.get(`/api/posts/${post.body.post.id}/comments`);
    assert.equal(res.status, 404);
    assert.equal((await quinn.get(`/api/posts/${post.body.post.id}`)).status, 404);
  });
});

describe('finding people', () => {
  it('matches on handle and display name, exact first', async () => {
    const rui = await signUp(server.base, 'rui', 'Rui Silva');
    await signUp(server.base, 'ruiz', 'Ruiz Diaz');
    await signUp(server.base, 'someone', 'Rui Fan');

    const res = await rui.get('/api/users/search?q=rui');
    const handles = res.body.results.map((u) => u.handle);
    assert.equal(handles[0], 'rui');
    assert.ok(handles.includes('ruiz'));
    assert.ok(handles.includes('someone'));
  });

  it('needs a real query — there is no browse-everyone list', async () => {
    const sam = await signUp(server.base, 'sam');
    assert.equal((await sam.get('/api/users/search?q=')).status, 400);
    assert.equal((await sam.get('/api/users/search?q=a')).status, 400);
  });

  it('exposes no recommendation endpoint', async () => {
    const tess = await signUp(server.base, 'tess');
    for (const path of [
      '/api/users/suggested',
      '/api/suggestions',
      '/api/discover',
      '/api/recommendations',
      '/api/people-you-may-know',
      '/api/trending',
      '/api/explore',
      '/api/ads',
    ]) {
      const res = await tess.get(path);
      assert.equal(res.status, 404, `${path} should not exist`);
    }
  });
});

describe('blocking', () => {
  it('ends the friendship and hides both sides', async () => {
    const uma = await signUp(server.base, 'uma');
    const vik = await signUp(server.base, 'vik');
    await befriend(uma, vik, 'vik');
    await vik.post('/api/posts', { body: 'before the block' });

    await uma.post('/api/users/vik/block');
    assert.deepEqual((await uma.get('/api/friends')).body.friends, []);
    assert.deepEqual(
      (await uma.get('/api/feed')).body.items.map((p) => p.body).filter((b) => b === 'before the block'),
      [],
    );
    assert.equal((await vik.get('/api/users/uma')).status, 403);
  });
});

describe('chat', () => {
  it('is friends-only and keeps messages in order', async () => {
    const wren = await signUp(server.base, 'wren');
    const xan = await signUp(server.base, 'xan');

    assert.equal((await wren.post('/api/chat/xan/messages', { body: 'hi' })).status, 403);

    await befriend(wren, xan, 'xan');
    for (const n of [1, 2, 3]) {
      await wren.post('/api/chat/xan/messages', { body: `from wren ${n}` });
      await xan.post('/api/chat/wren/messages', { body: `from xan ${n}` });
    }

    const thread = await xan.get('/api/chat/wren/messages');
    assert.deepEqual(
      thread.body.items.map((m) => m.body),
      ['from wren 1', 'from xan 1', 'from wren 2', 'from xan 2', 'from wren 3', 'from xan 3'],
    );
    assert.equal(thread.body.items[0].mine, false);
    assert.equal(thread.body.items[1].mine, true);
  });

  it('counts unread for you without telling the other person', async () => {
    const yuri = await signUp(server.base, 'yuri');
    const zed = await signUp(server.base, 'zed');
    await befriend(yuri, zed, 'zed');
    await yuri.post('/api/chat/zed/messages', { body: 'knock knock' });

    const zedList = await zed.get('/api/chat');
    assert.equal(zedList.body.conversations[0].unread, 1);

    // Nothing in the sender's view reveals whether it was read.
    const yuriList = await yuri.get('/api/chat');
    assert.equal(yuriList.body.conversations[0].unread, 0);
    assert.ok(!('readAt' in yuriList.body.conversations[0]));

    await zed.get('/api/chat/yuri/messages');
    assert.equal((await zed.get('/api/chat')).body.conversations[0].unread, 0);
  });
});
