import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { befriend, promote, signUp, startTestServer } from './helpers.js';
import { setClient } from '../src/moderation/classifier.js';
import { screen } from '../src/moderation/heuristics.js';
import { evaluate } from '../src/moderation/botsignals.js';
import { queryOne, run } from '../src/db.js';

let server;
before(async () => {
  server = await startTestServer();
});
after(async () => {
  setClient(null);
  await server.close();
});

/** A stand-in for the Anthropic client that returns a fixed verdict. */
function stubModel(verdict, { fail = false } = {}) {
  setClient({
    beta: {
      messages: {
        create: async () => {
          if (fail) throw new Error('simulated outage');
          return {
            model: 'stub-model',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: JSON.stringify(verdict) }],
          };
        },
      },
    },
  });
}

describe('heuristics', () => {
  it('lets ordinary speech through, including rude and political speech', async () => {
    for (const text of [
      'had a rough day, going to bed',
      'this policy is a disaster and the people behind it should be ashamed',
      'I disagree with absolutely everyone in this thread',
      'check this out https://example.com/article',
    ]) {
      assert.equal(screen(text).decision, 'allow', text);
    }
  });

  it('catches mechanical spam without judging content', async () => {
    const linkSpam = screen(Array.from({ length: 8 }, (_, i) => `https://x${i}.example`).join(' '));
    assert.equal(linkSpam.decision, 'hold');
    assert.ok(linkSpam.categories.includes('spam'));

    assert.equal(screen(`hi${'!'.repeat(60)}`).decision, 'hold');
    assert.equal(screen('@' + Array.from({ length: 15 }, (_, i) => `user_${i} @`).join('')).decision, 'hold');
  });
});

describe('the AI filter', () => {
  it('publishes what the model allows', async () => {
    stubModel({ verdict: 'allow', categories: [], rationale: 'ordinary', confidence: 'high' });
    const ann = await signUp(server.base, 'ann');
    const res = await ann.post('/api/posts', { body: 'a completely ordinary post' });
    assert.equal(res.body.post.state, undefined); // published posts carry no state flag
    assert.equal(res.body.moderation, null);
    assert.equal((await ann.get('/api/feed')).body.items.length, 1);
  });

  it('holds ambiguous content, visible only to its author, with a reason', async () => {
    stubModel({
      verdict: 'hold',
      categories: ['harassment'],
      rationale: 'could be targeted at a specific person',
      confidence: 'low',
    });
    const bea = await signUp(server.base, 'bea');
    const cal = await signUp(server.base, 'cal');
    await befriend(bea, cal, 'cal');

    const res = await bea.post('/api/posts', { body: 'something ambiguous about someone' });
    assert.equal(res.body.post.state, 'held');
    assert.equal(res.body.moderation.state, 'held');
    assert.match(res.body.moderation.rationale, /specific person/);

    // The author sees it; their friend does not.
    assert.equal((await bea.get('/api/feed')).body.items.length, 1);
    assert.equal((await cal.get('/api/feed')).body.items.length, 0);
  });

  it('blocks clear violations and does not post them', async () => {
    stubModel({
      verdict: 'block',
      categories: ['threats'],
      rationale: 'credible threat of violence',
      confidence: 'high',
    });
    const dee = await signUp(server.base, 'dee');
    const res = await dee.post('/api/posts', { body: 'a credible threat' });
    assert.equal(res.body.post, null);
    assert.equal(res.body.moderation.state, 'blocked');
    assert.equal((await dee.get('/api/feed')).body.items.length, 0);
  });

  it('keeps the service usable when the model is down', async () => {
    stubModel(null, { fail: true });
    const eli = await signUp(server.base, 'eli');
    const res = await eli.post('/api/posts', { body: 'posted during an outage' });

    // Default fail mode publishes and queues for review rather than silently
    // dropping what someone wrote.
    assert.equal(res.body.post.state, undefined);
    assert.equal((await eli.get('/api/feed')).body.items.length, 1);

    const event = queryOne(
      `SELECT * FROM moderation_events WHERE subject_type = 'post' AND subject_id = ?`,
      res.body.post.id,
    );
    assert.equal(event.source, 'fallback');
    assert.match(event.rationale, /filter unavailable/);
  });

  it('holds a message declined by the safety classifiers rather than guessing', async () => {
    setClient({
      beta: {
        messages: {
          create: async () => ({ model: 'stub-model', stop_reason: 'refusal', content: [] }),
        },
      },
    });
    const fay = await signUp(server.base, 'fay');
    const res = await fay.post('/api/posts', { body: 'something the classifier declines' });
    const event = queryOne(
      `SELECT * FROM moderation_events WHERE subject_id = ? AND subject_type = 'post'`,
      res.body.post.id,
    );
    assert.equal(event.source, 'fallback');
    assert.match(event.rationale, /filter_refusal/);
  });

  it('filters comments and direct messages too', async () => {
    stubModel({ verdict: 'hold', categories: ['spam'], rationale: 'held', confidence: 'medium' });
    const gil = await signUp(server.base, 'gil');
    const hugo = await signUp(server.base, 'hugo');
    await befriend(gil, hugo, 'hugo');

    stubModel({ verdict: 'allow', categories: [], rationale: '', confidence: 'high' });
    const post = await gil.post('/api/posts', { body: 'open thread' });

    stubModel({ verdict: 'hold', categories: ['spam'], rationale: 'held', confidence: 'medium' });
    const comment = await hugo.post(`/api/posts/${post.body.post.id}/comments`, { body: 'iffy' });
    assert.equal(comment.body.comment.state, 'held');
    assert.equal((await gil.get(`/api/posts/${post.body.post.id}/comments`)).body.items.length, 0);

    const message = await hugo.post('/api/chat/gil/messages', { body: 'iffy dm' });
    assert.equal(message.body.message.state, 'held');
    assert.equal((await gil.get('/api/chat/hugo/messages')).body.items.length, 0);
  });

  it('holds the same thing posted over and over', async () => {
    setClient(null);
    process.env.AI_FILTER_ENABLED = 'true';
    const ida = await signUp(server.base, 'ida');
    let last;
    for (let n = 0; n < 5; n += 1) {
      last = await ida.post('/api/posts', { body: 'buy my thing, it is the best thing' });
    }
    assert.equal(last.body.post.state, 'held');
  });
});

describe('appeal and review', () => {
  it('lets an author see the reason and ask for a human', async () => {
    stubModel({
      verdict: 'hold',
      categories: ['harassment'],
      rationale: 'ambiguous',
      confidence: 'low',
    });
    const jan = await signUp(server.base, 'jan');
    const post = await jan.post('/api/posts', { body: 'held content for appeal' });

    const mine = await jan.get('/api/me/moderation');
    assert.equal(mine.body.events.length, 1);
    assert.equal(mine.body.events[0].decision, 'hold');
    assert.equal(mine.body.events[0].subject.body, 'held content for appeal');

    const kaz = await signUp(server.base, 'kaz');
    await promote('kaz');

    const queue = await kaz.get('/api/moderation/queue');
    const event = queue.body.events.find((e) => e.subjectId === post.body.post.id);
    assert.ok(event, 'held post should be in the moderator queue');

    await kaz.post(`/api/moderation/events/${event.id}/resolve`, {
      outcome: 'overturned',
      note: 'fine on a second read',
    });

    const row = queryOne('SELECT state FROM posts WHERE id = ?', post.body.post.id);
    assert.equal(row.state, 'published');
  });

  it('refuses moderator endpoints to ordinary accounts', async () => {
    const lee = await signUp(server.base, 'lee');
    assert.equal((await lee.get('/api/moderation/queue')).status, 403);
    assert.equal((await lee.get('/api/moderation/accounts')).status, 403);
  });

  it('records a report for a human to look at', async () => {
    stubModel({ verdict: 'allow', categories: [], rationale: '', confidence: 'high' });
    const mia = await signUp(server.base, 'mia');
    const nils = await signUp(server.base, 'nils');
    await befriend(mia, nils, 'nils');
    const post = await mia.post('/api/posts', { body: 'something nils objects to' });

    const report = await nils.post('/api/reports', {
      subjectType: 'post',
      subjectId: post.body.post.id,
      reason: 'this is about me and I want it looked at',
    });
    assert.equal(report.status, 200);

    const ozzy = await signUp(server.base, 'ozzy');
    await promote('ozzy');
    const queue = await ozzy.get('/api/moderation/queue');
    assert.equal(queue.body.reports.length, 1);
    assert.equal(queue.body.reports[0].subject.body, 'something nils objects to');
  });
});

describe('automated-account detection', () => {
  it('scores burst posting and queues it for a person, without suspending anyone', async () => {
    setClient(null);
    const bot = await signUp(server.base, 'clockwork');
    const me = await bot.get('/api/me');
    const userId = queryOne('SELECT id FROM users WHERE handle = ?', 'clockwork').id;
    assert.equal(me.body.user.handle, 'clockwork');

    // Post history written directly so the timing is deterministic: 30 posts,
    // exactly 2 seconds apart, all identical.
    const start = Date.now() - 60 * 1000;
    for (let n = 0; n < 30; n += 1) {
      run(
        'INSERT INTO posts (author_id, body, created_at, state) VALUES (?, ?, ?, ?)',
        userId,
        'engagement content, follow me https://spam.example',
        start + n * 2000,
        'published',
      );
    }

    const result = evaluate(userId, { force: true });
    assert.ok(result.score >= 65, `expected a high score, got ${result.score}`);
    assert.ok(result.queued, 'account should be queued for review');
    const keys = result.signals.map((s) => s.key);
    assert.ok(keys.includes('cadence_regularity'));
    assert.ok(keys.includes('content_duplication'));

    // Scoring alone changes nothing about the account.
    assert.equal(queryOne('SELECT status FROM users WHERE id = ?', userId).status, 'active');
  });

  it('leaves ordinary accounts alone', async () => {
    const human = await signUp(server.base, 'human');
    const userId = queryOne('SELECT id FROM users WHERE handle = ?', 'human').id;
    const gaps = [42_000, 900_000, 61_000, 3_600_000, 120_000, 400_000];
    let at = Date.now() - 6 * 60 * 60 * 1000;
    for (const [i, gap] of gaps.entries()) {
      at += gap;
      run(
        'INSERT INTO posts (author_id, body, created_at, state) VALUES (?, ?, ?, ?)',
        userId,
        `a normal thought number ${i}`,
        at,
        'published',
      );
    }
    void human;
    const result = evaluate(userId, { force: true });
    assert.ok(result.score < 65, `ordinary account scored ${result.score}`);
    assert.equal(result.queued, false);
  });

  it('needs a moderator to suspend, and a moderator can undo it', async () => {
    const suspect = await signUp(server.base, 'suspect');
    const userId = queryOne('SELECT id FROM users WHERE handle = ?', 'suspect').id;
    const mod = await signUp(server.base, 'themod');
    await promote('themod');

    await mod.post('/api/moderation/accounts/suspect/resolve', {
      outcome: 'confirmed',
      note: 'clear automation',
      suspend: true,
    });
    assert.equal(queryOne('SELECT status FROM users WHERE id = ?', userId).status, 'suspended');
    assert.equal((await suspect.get('/api/feed')).status, 401);

    await mod.post('/api/moderation/accounts/suspect/resolve', { outcome: 'cleared' });
    assert.equal(queryOne('SELECT status FROM users WHERE id = ?', userId).status, 'active');
  });

  it('does not re-queue an account a moderator has already cleared', async () => {
    const cleared = await signUp(server.base, 'cleared_one');
    void cleared;
    const userId = queryOne('SELECT id FROM users WHERE handle = ?', 'cleared_one').id;
    const mod = await signUp(server.base, 'themod2');
    await promote('themod2');
    await mod.post('/api/moderation/accounts/cleared_one/resolve', { outcome: 'cleared' });

    const start = Date.now() - 60 * 1000;
    for (let n = 0; n < 30; n += 1) {
      run(
        'INSERT INTO posts (author_id, body, created_at, state) VALUES (?, ?, ?, ?)',
        userId,
        'identical text again and again',
        start + n * 2000,
        'published',
      );
    }
    const result = evaluate(userId, { force: true });
    assert.ok(result.score >= 65);
    assert.equal(result.queued, false, 'a cleared account should not be re-queued automatically');
  });
});
