// Populate a database with a small, plausible set of people and posts so you
// can look at the thing. Safe to re-run: it refuses to touch a database that
// already has accounts in it.
//
//   npm run seed
//
// Every seeded account uses the password: seed-password-1234

import { hashPassword } from '../src/auth.js';
import config from '../src/config.js';
import { getDb, now, pairKey, queryOne, run } from '../src/db.js';

const PASSWORD = 'seed-password-1234';
const MINUTE = 60 * 1000;

const PEOPLE = [
  ['maya', 'Maya Okonjo', 'Bike mechanic. Slow bread enthusiast.', 'admin'],
  ['tomas', 'Tomás Ferreira', 'Teaches secondary school physics.', 'user'],
  ['priya', 'Priya Raman', 'Ceramics, mostly badly.', 'user'],
  ['jonah', 'Jonah Beckett', 'Retired. Two dogs, one opinion.', 'user'],
  ['leila', 'Leila Haddad', 'Archivist. Ask me about card catalogues.', 'user'],
];

const FRIENDSHIPS = [
  ['maya', 'tomas'],
  ['maya', 'priya'],
  ['tomas', 'priya'],
  ['priya', 'leila'],
  ['jonah', 'maya'],
];

const POSTS = [
  ['maya', 'Rebuilt the headset on the touring bike. It is quiet again for the first time since March.', 240],
  ['tomas', 'Year 10 built a spectrometer out of a cereal box today. Two of them got usable sodium lines.', 200],
  ['priya', 'Third attempt at a celadon glaze. Third kiln disaster. I am going to blame the kiln.', 165],
  ['jonah', 'The dogs have decided 5:40am is morning now. I was not consulted.', 120],
  ['maya', 'Anyone got a spare 27.2 seatpost clamp sitting in a drawer?', 95],
  ['leila', 'Spent the afternoon with a box of 1931 shipping manifests. Someone had drawn a very good cat in the margin.', 60],
  ['tomas', 'Marking done. Entire evening reclaimed.', 25],
  ['priya', 'Kiln was in fact fine. It was me.', 8],
];

const COMMENTS = [
  [2, 'tomas', 'Post a photo of the cat drawing?', 40],
  [2, 'maya', 'Seconded.', 35],
  [0, 'jonah', 'A quiet headset is one of life\'s underrated pleasures.', 180],
  [7, 'maya', 'It is always us.', 5],
];

const MESSAGES = [
  ['maya', 'tomas', 'Are you around Saturday? I can take a look at that wheel.', 300],
  ['tomas', 'maya', 'Saturday works. I will bring the wheel and some coffee.', 290],
  ['maya', 'tomas', 'Deal.', 288],
];

function main() {
  getDb();
  if (queryOne('SELECT 1 AS ok FROM users LIMIT 1')) {
    console.error(`Refusing to seed: ${config.databasePath} already has accounts.`);
    console.error('Delete the database file first if you want a fresh one.');
    process.exit(1);
  }

  const at = now();
  const ids = new Map();

  for (const [handle, displayName, bio, role] of PEOPLE) {
    const { hash, salt } = hashPassword(PASSWORD);
    const info = run(
      `INSERT INTO users (handle, display_name, bio, password_hash, password_salt, role, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      handle,
      displayName,
      bio,
      hash,
      salt,
      role,
      at - 30 * 24 * 60 * MINUTE,
    );
    ids.set(handle, Number(info.lastInsertRowid));
  }

  for (const [a, b] of FRIENDSHIPS) {
    const [x, y] = pairKey(ids.get(a), ids.get(b));
    run('INSERT INTO friendships (user_a_id, user_b_id, created_at) VALUES (?, ?, ?)', x, y, at);
    run(
      `INSERT INTO friend_requests (from_user_id, to_user_id, status, created_at, responded_at)
       VALUES (?, ?, 'accepted', ?, ?)`,
      ids.get(a),
      ids.get(b),
      at,
      at,
    );
  }

  const postIds = [];
  for (const [handle, body, minutesAgo] of POSTS) {
    const info = run(
      `INSERT INTO posts (author_id, body, created_at, state) VALUES (?, ?, ?, 'published')`,
      ids.get(handle),
      body,
      at - minutesAgo * MINUTE,
    );
    postIds.push(Number(info.lastInsertRowid));
  }

  for (const [postIndex, handle, body, minutesAgo] of COMMENTS) {
    run(
      `INSERT INTO comments (post_id, author_id, body, created_at, state)
       VALUES (?, ?, ?, ?, 'published')`,
      postIds[postIndex],
      ids.get(handle),
      body,
      at - minutesAgo * MINUTE,
    );
  }

  for (const [from, to, body, minutesAgo] of MESSAGES) {
    const [x, y] = pairKey(ids.get(from), ids.get(to));
    let conversation = queryOne(
      'SELECT id FROM conversations WHERE user_a_id = ? AND user_b_id = ?',
      x,
      y,
    );
    if (!conversation) {
      const info = run(
        'INSERT INTO conversations (user_a_id, user_b_id, created_at) VALUES (?, ?, ?)',
        x,
        y,
        at,
      );
      conversation = { id: Number(info.lastInsertRowid) };
    }
    run(
      `INSERT INTO messages (conversation_id, sender_id, body, created_at, state)
       VALUES (?, ?, ?, ?, 'published')`,
      conversation.id,
      ids.get(from),
      body,
      at - minutesAgo * MINUTE,
    );
  }

  console.log(`Seeded ${PEOPLE.length} people, ${POSTS.length} posts, ${MESSAGES.length} messages.`);
  console.log(`Sign in as any of: ${PEOPLE.map(([h]) => h).join(', ')}`);
  console.log(`Password: ${PASSWORD}`);
  console.log('maya is an admin, so she can see the moderation queue.');
}

main();
