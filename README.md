# PlainSquare

A social network built as the inverse of the current ones.

Your feed is the posts written by you and your friends, in the order they wrote
them. Comments appear under a post oldest-first, all of them, to everyone who
can see the post. You find people by searching for them. There are no ads.

Two things use AI, and both are on the moderation side rather than the feed
side: a **content filter** that screens posts, comments and messages before
they reach anyone, and **automated-account detection** that flags likely bot
accounts for a human moderator.

The product rules and the code that enforces each one are in
[`docs/PRINCIPLES.md`](docs/PRINCIPLES.md).

## What it does

| | |
|---|---|
| **Feed** | You and your friends, strictly chronological. Newest-first or oldest-first, no third option. |
| **Comments** | Every comment on a post, oldest first. Nothing collapsed or promoted. |
| **Finding people** | Search by name or handle. No suggestions, no "people you may know". |
| **Friends** | Mutual, by request and acceptance. No followers. |
| **Chat** | Direct messages between friends. No read receipts, no typing indicators. |
| **AI filter** | Screens every post, comment and message. Publishes, holds for review, or blocks — with a rationale the author can read and appeal. |
| **Bot detection** | Scores account *behaviour*, queues the suspicious for a human. Never auto-suspends. |
| **Ads** | None, and no data collection that only advertising would need. |

## Running it

Needs Node 22.5 or newer. One runtime dependency (the Anthropic SDK); storage is
Node's built-in SQLite, so there is nothing to compile and no database to
install.

```bash
npm install
npm run seed     # optional: five people, some posts, a conversation
npm start        # http://localhost:3000
```

The seed accounts all use the password `seed-password-1234`; `maya` is an admin
and can see the moderation queue.

```bash
npm test         # 35 tests, no network needed
```

Configuration is environment variables — see [`.env.example`](.env.example) for
the full list with defaults. The two worth knowing:

```bash
ANTHROPIC_API_KEY=sk-ant-...   # turns on the model pass of the filter
IP_HASH_SECRET=<random string> # set this in production, see below
```

## The AI filter

Every post, comment and direct message goes through `review()` in
`src/moderation/filter.js` before it becomes visible to anyone else. It runs in
two stages:

1. **Heuristics** (always, no network): link spam, mention sprays, character
   flooding, invisible-character obfuscation, known scam phrasing, and the same
   thing posted repeatedly within an hour. These are mechanical checks. They do
   not read meaning and cannot disagree with an opinion.

2. **A model pass** (when `ANTHROPIC_API_KEY` is set): Claude Opus 5, given a
   policy and a fixed JSON schema, returns one of three verdicts with a
   one-sentence rationale.

The three outcomes are the whole vocabulary:

| Outcome | What happens |
|---|---|
| **published** | Visible to the people it was addressed to. |
| **held** | Visible only to the author and moderators, queued for human review. |
| **blocked** | Not delivered. The author is told, and can appeal. |

The policy is written to be permissive. Rudeness, profanity, argument, dark
humour, venting, and strong political opinion are explicitly allowed. Only
unambiguous harms are blocked — credible threats, sexual content involving
minors, encouragement of self-harm, doxxing and targeted harassment, malware and
phishing. Anything genuinely ambiguous is *held* rather than decided, on the
principle that a machine should escalate a hard call rather than make it.

Three properties matter more than the accuracy of any single verdict:

- **Every non-allow decision is recorded** with its rationale, its source
  (heuristics, model, or fallback), the model that produced it, and how long it
  took.
- **The author can read the rationale** on their own page and ask for a human to
  look again.
- **Filter downtime is not the author's problem.** If the model is unreachable
  or declines to classify, the default is to publish and queue for review rather
  than to silently drop what someone wrote. Set
  `AI_FILTER_FAIL_MODE=hold` if you would rather fail closed.

Without an API key the filter degrades to heuristics only, and the service keeps
working.

## Automated-account detection

`src/moderation/botsignals.js` scores each account 0–100 from seven behavioural
signals: signup clustering by hashed origin, duplicate content ratio, posting
cadence regularity (humans are irregular; timers are not), burst posting, friend
request sprays with low acceptance, link ratio, and new-account posting volume.
Each contributing signal carries a plain-English explanation that the moderator
sees.

Scope is deliberately narrow. It looks at behaviour *on this service* only —
never at what people say, how they write, who they are, or anything off-platform.
There is no identity verification and no device fingerprinting.

**The score never acts on its own.** At `BOT_REVIEW_THRESHOLD` (default 65) the
account is queued for a human moderator with its signal breakdown. Suspension is
an explicit, reversible human decision. A moderator's verdict is sticky: an
account they have cleared is not re-queued by a later recompute.

## Layout

```
src/
  server.js            HTTP server, security headers, static files
  http.js              small router, JSON bodies, cookies, errors
  config.js            all configuration, one place
  db.js  schema.sql    node:sqlite, schema, transactions
  auth.js              scrypt passwords, sessions, IP hashing
  social.js            relationships and the one visibility rule
  events.js            server-sent events for live updates
  ratelimit.js         fixed-window limiter
  moderation/
    filter.js          the AI filter, end to end
    heuristics.js      deterministic pre-checks
    classifier.js      the Claude call and its failure handling
    botsignals.js      automated-account scoring
  routes/              auth, users, friends, posts, chat, moderation
public/                the client: no framework, no build step
test/                  35 tests over the API and the filter
```

Visibility is decided in exactly one function — `canSeePost` in `src/social.js`
— with a matching SQL fragment for list queries, so the rule cannot drift
between the feed, search, a profile, and a permalink.

## Security notes

- Passwords: scrypt (N=16384), per-user salt, constant-time comparison. Login
  does the same work whether or not the handle exists, so it does not leak which
  accounts are real.
- Sessions: 256-bit random token, stored only as an HMAC, `HttpOnly` +
  `SameSite=Lax` cookie. Changing a password invalidates every other session.
- IP addresses: HMAC-hashed with `IP_HASH_SECRET` before storage, truncated,
  never stored in the clear. Set `IP_HASH_SECRET` in production — without it a
  random secret is generated per boot, which is safe but logs everyone out on
  restart.
- CSP: `default-src 'self'` with no inline script or style. Third-party
  resources of any kind are blocked, including inline styles this app's own
  client might add — which is the point.
- Set `COOKIE_SECURE=1` behind HTTPS.

## Limits and what would need doing next

Honest about what this is: a complete, working, single-process implementation,
not a deployed service at scale.

- **Single process.** Rate limits and SSE connections are in memory, so running
  more than one node needs them moved to shared storage. SQLite in WAL mode is
  fine for a small instance; a larger one wants Postgres.
- **The filter is synchronous on the write path.** A post waits on the model
  call (6s timeout, falls back cleanly). At volume this should move to a queue
  with optimistic publish.
- **No media.** Text only. Images would need storage, and image moderation is a
  different problem than text moderation.
- **No email.** So no password reset, and no email verification — which is also
  why signup clustering is the only origin signal available.
- **Moderator tooling is minimal.** A queue, a decision, and a note. No bulk
  actions, no audit export.
- **The bot detector will have false positives.** That is why it queues rather
  than acts, and why the thresholds are configurable.
