# Principles

These are product rules, not aspirations. Each one names the code that enforces
it, so a change of heart has to be a visible change of code.

## 1. No algorithm

Your feed is the posts written by you and your friends, in the order they were
written. That is the entire selection rule.

There is no ranking function anywhere in this codebase. There is no engagement
score, no dwell time, no click-through, no "because you interacted with", no
re-ordering of any kind. The only reader-facing choice is which end of the
timeline to start from — newest-first or oldest-first — and both are strictly
chronological.

Comments work the same way: every comment on a post, oldest first, shown to
everyone who can see the post. Nothing is collapsed, promoted, hidden as
"low quality", or sorted by anything but time.

*Enforced in:* `src/routes/posts.js` (`ORDER BY created_at, id` and nothing
else), `src/schema.sql` (there is no score column to sort by).

## 2. No recommendations

The only way to find a person is to search for them by name or handle.

There is no "people you may know", no suggested accounts, no contact-book
upload, no friend-of-friend traversal, no trending page, no discover tab. The
API has no endpoint that returns people you did not ask for. Search ranks
exact-handle first, then prefix, then substring — that is about matching what
you typed, not about who we would like you to see.

*Enforced in:* `src/routes/users.js`. There is a test asserting the
recommendation endpoints do not exist (`test/social.test.js`).

## 3. No ads

There is no advertising. There is no advertiser, so there is nobody whose
interests compete with the reader's.

Consequently there is also no reason to collect the things advertising needs:
no impression log, no view counter, no interest profile, no tracking pixel, no
analytics script. The Content-Security-Policy served with every page forbids
loading any third-party resource at all, so an ad tag cannot be added without
someone deliberately loosening it.

*Enforced in:* `src/schema.sql` (no ad or impression tables), `src/server.js`
(CSP `default-src 'self'`).

## 4. Chat and posts, and that is the product

Posts, comments, and direct messages between friends. No stories, no reels, no
live video, no groups, no pages, no marketplace, no reactions, no likes.

There are no likes specifically because a like is a ranking signal wearing a
friendly face. If you want to tell someone you liked their post, the comment
box is right there.

## 5. Friendship is mutual and consensual

Friendship requires a request and an acceptance, and either side can end it.
There are no followers and no asymmetric edges, so nobody accumulates an
audience they can broadcast to. A stranger's post cannot reach you.

*Enforced in:* `src/routes/friends.js`, `src/social.js` (`canSeePost`).

## 6. Surveillance is not a feature

- IP addresses are hashed with a server secret before they are stored. The raw
  address is never written down.
- Passwords are hashed with scrypt.
- There are no read receipts, no typing indicators, no "last seen". Your own
  read position in a conversation is stored so you can see what is new; it is
  never shown to the other person.
- Nothing records what you looked at, how long you looked at it, or what you
  scrolled past.

*Enforced in:* `src/auth.js` (`hashIp`), `src/schema.sql`
(`conversation_reads` is per-user and never exposed), `src/routes/chat.js`.

## 7. The filter is accountable to the person it acts on

Content moderation is machine-assisted and human-decided.

- Every hold and every block writes a `moderation_event` with a rationale.
- The author can read that rationale, in their own words, on their own page.
- The author can ask for a human review of any decision.
- A moderator's decision is recorded against their account.
- When the filter is unavailable, the default is to publish and queue for
  review rather than to silently swallow what someone wrote.

The filter is tuned to be permissive. Rudeness, profanity, argument, dark
humour, venting, and strong political opinion are all allowed. Only a short list
of unambiguous harms is blocked outright; everything genuinely ambiguous is held
for a person to look at rather than decided by a machine.

*Enforced in:* `src/moderation/filter.js`, `src/routes/moderation.js`.

## 8. Automated-account detection looks at behaviour, not people

The bot detector scores *what an account does on this service* — posting
cadence, duplicate content, request sprays, signup clustering. It does not look
at what people say, how they write, who they are, or anything about them off
this service. There is no identity verification and no device fingerprinting.

The score never acts on its own. At the threshold it puts the account in front
of a human moderator, who decides. Suspension is always an explicit human act,
and it is reversible.

*Enforced in:* `src/moderation/botsignals.js`,
`src/routes/moderation.js`. There are tests asserting that scoring alone
suspends nobody and that a cleared account is not re-queued.

## 9. Growth is not a goal

Nothing in this system is designed to increase time-on-site. There are no
notifications engineered to pull you back, no streaks, no infinite scroll that
loads before you ask, no unread badge that counts things you did not ask to be
counted. When there is nothing new, the page says so and you can leave.
