// PlainSquare client.
//
// Everything the server sends is already in order. This file renders it in that
// order and does not sort, score, or re-rank anything.

const state = {
  me: null,
  limits: { postBody: 5000, commentBody: 2000, messageBody: 4000 },
  feedOrder: 'newest',
  route: { name: 'feed', arg: null },
  pendingFriendRequests: 0,
  unreadChats: 0,
  events: null,
};

/* ---------------------------------------------------------------- helpers */

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  let payload = {};
  try {
    payload = await res.json();
  } catch {
    /* empty body */
  }
  if (!res.ok) {
    const err = new Error(payload.error ?? `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return payload;
}

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'html') node.innerHTML = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2).toLowerCase(), value);
    else if (value === true) node.setAttribute(key, '');
    else node.setAttribute(key, value);
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child.nodeType ? child : document.createTextNode(String(child)));
  }
  return node;
}

function clear(node) {
  while (node.firstChild) node.firstChild.remove();
  return node;
}

let toastTimer = null;
function toast(message) {
  const node = document.getElementById('toast');
  node.textContent = message;
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    node.hidden = true;
  }, 4000);
}

function when(ms) {
  const date = new Date(ms);
  const diff = (Date.now() - ms) / 1000;
  const label =
    diff < 45
      ? 'just now'
      : diff < 3600
        ? `${Math.round(diff / 60)}m ago`
        : diff < 86400
          ? `${Math.round(diff / 3600)}h ago`
          : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  return el('time', { datetime: date.toISOString(), title: date.toLocaleString(), text: label });
}

/** Render a body as text plus bare links. Never innerHTML with user content. */
function bodyNode(text, className) {
  const node = el('p', { class: className });
  const pattern = /\bhttps?:\/\/[^\s<>"')]+/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > last) node.append(text.slice(last, match.index));
    node.append(
      el('a', { href: match[0], rel: 'noopener noreferrer nofollow', target: '_blank', text: match[0] }),
    );
    last = match.index + match[0].length;
  }
  if (last < text.length) node.append(text.slice(last));
  return node;
}

function personRow(person, ...actions) {
  return el(
    'div',
    { class: 'person' },
    el(
      'div',
      { class: 'who' },
      el('a', { class: 'name', href: `#/u/${person.handle}`, text: person.displayName }),
      el('div', { class: 'handle', text: `@${person.handle}` }),
      person.bio ? el('div', { class: 'bio', text: person.bio }) : null,
    ),
    el('div', { class: 'row' }, ...actions),
  );
}

function moderationNotice(moderation) {
  if (!moderation) return null;
  return el(
    'div',
    { class: `notice ${moderation.state}` },
    el('strong', { text: moderation.message }),
    moderation.rationale ? el('div', { class: 'small', text: moderation.rationale }) : null,
  );
}

/* ------------------------------------------------------------------ views */

const view = () => document.getElementById('view');

function setHeading(title, subtitle) {
  return el(
    'header',
    { class: 'section-head' },
    el('h2', { text: title }),
    subtitle ? el('p', { text: subtitle }) : null,
  );
}

/* --- feed --- */

let feedCursor = null;
let feedList = null;
// Bumped on every render. An in-flight load whose token is stale belongs to a
// view the reader has already navigated away from, so it drops its results.
let renderToken = 0;

async function renderFeed() {
  const token = (renderToken += 1);
  const root = clear(view());
  root.append(
    setHeading(
      'Feed',
      `You and your friends, ${state.feedOrder === 'newest' ? 'newest first' : 'oldest first'}. Nothing else.`,
    ),
  );
  root.append(composer());

  feedList = el('div', { class: 'timeline' });
  root.append(feedList);

  const more = el('button', {
    id: 'load-more',
    text: 'Load older posts',
    onclick: () => loadFeed(),
  });
  root.append(el('div', { class: 'row gap-top' }, more));

  feedCursor = null;
  await loadFeed({ first: true, token });
}

async function loadFeed({ first = false, token = renderToken } = {}) {
  const button = document.getElementById('load-more');
  const list = feedList;
  if (button) button.disabled = true;
  try {
    const query = new URLSearchParams({ limit: '25' });
    if (feedCursor) query.set('cursor', feedCursor);
    const data = await api(`/api/feed?${query}`);
    if (token !== renderToken) return; // a newer render owns the view now
    state.feedOrder = data.order;

    if (first && data.items.length === 0) {
      list.append(
        el(
          'div',
          { class: 'empty' },
          el('p', { text: 'Nothing here yet.' }),
          el('p', {
            class: 'small',
            text: 'Your feed fills up when you post, or when someone you have added as a friend posts. Use Search to find people by name.',
          }),
        ),
      );
    }
    for (const post of data.items) list.append(postCard(post));
    feedCursor = data.nextCursor;
    if (button) {
      button.hidden = !data.nextCursor;
      button.disabled = false;
    }
  } catch (err) {
    toast(err.message);
    if (button) button.disabled = false;
  }
}

function composer() {
  const textarea = el('textarea', {
    placeholder: 'Say something to your friends.',
    maxlength: String(state.limits.postBody),
  });
  const counter = el('span', { class: 'counter', text: `0 / ${state.limits.postBody}` });
  const submit = el('button', { class: 'primary', text: 'Post' });
  const card = el(
    'form',
    { class: 'card composer' },
    textarea,
    el('footer', {}, counter, submit),
  );

  textarea.addEventListener('input', () => {
    counter.textContent = `${textarea.value.length} / ${state.limits.postBody}`;
    counter.classList.toggle('over', textarea.value.length > state.limits.postBody);
  });

  card.addEventListener('submit', async (event) => {
    event.preventDefault();
    const body = textarea.value.trim();
    if (!body) return;
    submit.disabled = true;
    try {
      const data = await api('/api/posts', { method: 'POST', body: { body } });
      textarea.value = '';
      counter.textContent = `0 / ${state.limits.postBody}`;
      const notice = moderationNotice(data.moderation);
      if (notice) card.append(notice);
      if (data.post) {
        if (state.feedOrder === 'newest') feedList.prepend(postCard(data.post));
        else feedList.append(postCard(data.post));
      }
    } catch (err) {
      toast(err.message);
    } finally {
      submit.disabled = false;
    }
  });

  return card;
}

function postCard(post) {
  const card = el('article', { class: 'post', 'data-post-id': String(post.id) });

  card.append(
    el(
      'div',
      { class: 'post-head' },
      el('a', { class: 'name', href: `#/u/${post.author.handle}`, text: post.author.displayName }),
      el('span', { class: 'handle', text: `@${post.author.handle}` }),
      when(post.createdAt),
      post.state ? el('span', { class: `pill ${post.state}`, text: post.state }) : null,
    ),
  );
  card.append(bodyNode(post.body, 'post-body'));

  const commentsWrap = el('div', { class: 'comments', hidden: true });
  const toggle = el('button', {
    class: 'linkish',
    text: post.commentCount ? `${post.commentCount} comment${post.commentCount === 1 ? '' : 's'}` : 'Comment',
    onclick: async () => {
      if (commentsWrap.hidden) {
        commentsWrap.hidden = false;
        if (!commentsWrap.dataset.loaded) await loadComments(post.id, commentsWrap);
      } else {
        commentsWrap.hidden = true;
      }
    },
  });

  const foot = el('div', { class: 'post-foot' }, toggle);
  if (post.author.handle === state.me.handle) {
    foot.append(
      el('button', {
        class: 'linkish danger',
        text: 'Delete',
        onclick: async () => {
          if (!confirm('Delete this post?')) return;
          await api(`/api/posts/${post.id}`, { method: 'DELETE' });
          card.remove();
        },
      }),
    );
  } else {
    foot.append(
      el('button', {
        class: 'linkish',
        text: 'Report',
        onclick: () => reportSubject('post', post.id),
      }),
    );
  }
  card.append(foot, commentsWrap);
  return card;
}

async function loadComments(postId, wrap) {
  clear(wrap);
  wrap.dataset.loaded = '1';
  try {
    // Oldest first, every one of them. No collapsing and no "top comment", so
    // page through until the server says there is nothing left.
    let cursor = null;
    let count = 0;
    for (let page = 0; page < 20; page += 1) {
      const query = new URLSearchParams({ limit: '200' });
      if (cursor) query.set('cursor', cursor);
      const data = await api(`/api/posts/${postId}/comments?${query}`);
      for (const comment of data.items) wrap.append(commentNode(comment));
      count += data.items.length;
      cursor = data.nextCursor;
      if (!cursor) break;
    }
    if (count === 0) {
      wrap.append(el('p', { class: 'small muted', text: 'No comments yet.' }));
    }
    wrap.append(commentForm(postId, wrap));
  } catch (err) {
    wrap.append(el('p', { class: 'error', text: err.message }));
  }
}

function commentNode(comment) {
  return el(
    'div',
    { class: 'comment' },
    el(
      'div',
      { class: 'comment-meta' },
      el('a', { class: 'name', href: `#/u/${comment.author.handle}`, text: comment.author.displayName }),
      ' · ',
      when(comment.createdAt),
      comment.state ? el('span', { class: `pill ${comment.state}`, text: comment.state }) : null,
    ),
    bodyNode(comment.body, 'comment-body'),
  );
}

function commentForm(postId, wrap) {
  const input = el('textarea', {
    placeholder: 'Add a comment',
    maxlength: String(state.limits.commentBody),
    rows: '2',
  });
  const button = el('button', { class: 'primary', text: 'Reply' });
  const form = el('form', { class: 'stack' }, input, el('div', { class: 'row' }, button));

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const body = input.value.trim();
    if (!body) return;
    button.disabled = true;
    try {
      const data = await api(`/api/posts/${postId}/comments`, { method: 'POST', body: { body } });
      input.value = '';
      if (data.comment) wrap.insertBefore(commentNode(data.comment), form);
      const notice = moderationNotice(data.moderation);
      if (notice) wrap.insertBefore(notice, form);
    } catch (err) {
      toast(err.message);
    } finally {
      button.disabled = false;
    }
  });
  return form;
}

/* --- search --- */

async function renderSearch() {
  const root = clear(view());
  root.append(
    setHeading(
      'Search',
      'The only way to find people here. No suggestions, no "people you may know", no contact upload.',
    ),
  );

  const input = el('input', { type: 'text', placeholder: 'Name or handle', name: 'q' });
  const scope = el(
    'div',
    { class: 'row' },
    el('button', { class: 'primary', type: 'submit', text: 'Find people' }),
    el('button', { type: 'button', text: 'Search my posts', id: 'search-posts' }),
  );
  const form = el('form', { class: 'card stack' }, el('label', {}, 'Search', input), scope);
  const results = el('div', { class: 'people gap-top' });
  root.append(form, results);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    await runPeopleSearch(input.value, results);
  });
  scope.querySelector('#search-posts').addEventListener('click', async () => {
    await runPostSearch(input.value, results);
  });
  input.focus();
}

async function runPeopleSearch(q, results) {
  clear(results);
  if (q.trim().length < 2) {
    results.append(el('p', { class: 'muted small', text: 'Type at least 2 characters.' }));
    return;
  }
  try {
    const data = await api(`/api/users/search?q=${encodeURIComponent(q.trim())}`);
    if (data.results.length === 0) {
      results.append(el('div', { class: 'empty', text: 'Nobody matched that.' }));
      return;
    }
    for (const person of data.results) {
      results.append(personRow(person, relationshipButton(person)));
    }
  } catch (err) {
    results.append(el('p', { class: 'error', text: err.message }));
  }
}

async function runPostSearch(q, results) {
  clear(results);
  if (q.trim().length < 2) {
    results.append(el('p', { class: 'muted small', text: 'Type at least 2 characters.' }));
    return;
  }
  try {
    const data = await api(`/api/search/posts?q=${encodeURIComponent(q.trim())}`);
    if (data.items.length === 0) {
      results.append(el('div', { class: 'empty', text: 'No posts matched that.' }));
      return;
    }
    for (const post of data.items) results.append(postCard(post));
  } catch (err) {
    results.append(el('p', { class: 'error', text: err.message }));
  }
}

function relationshipButton(person) {
  const type = person.relationship?.type ?? 'none';
  if (type === 'self') return el('span', { class: 'small muted', text: 'This is you' });
  if (type === 'friends') return el('a', { class: 'small', href: `#/chat/${person.handle}`, text: 'Message' });
  if (type === 'request_sent') return el('span', { class: 'small muted', text: 'Request sent' });
  if (type === 'request_received') {
    return el('button', {
      text: 'Accept',
      onclick: async (event) => {
        await api(`/api/friends/requests/${person.relationship.requestId}/accept`, { method: 'POST' });
        event.target.replaceWith(el('span', { class: 'small muted', text: 'Friends' }));
        refreshCounts();
      },
    });
  }
  if (type === 'blocked') return el('span', { class: 'small muted', text: 'Blocked' });
  if (type === 'unavailable') return el('span', { class: 'small muted', text: 'Unavailable' });
  return el('button', {
    text: 'Add friend',
    onclick: async (event) => {
      try {
        await api('/api/friends/requests', { method: 'POST', body: { handle: person.handle } });
        event.target.replaceWith(el('span', { class: 'small muted', text: 'Request sent' }));
      } catch (err) {
        toast(err.message);
      }
    },
  });
}

/* --- profile --- */

async function renderProfile(handle) {
  const root = clear(view());
  try {
    const data = await api(`/api/users/${encodeURIComponent(handle)}`);
    const person = { ...data.user, relationship: data.relationship };
    root.append(
      el(
        'div',
        { class: 'card' },
        el('div', { class: 'spread' }, el('h2', { text: data.user.displayName }), relationshipButton(person)),
        el('p', { class: 'muted small', text: `@${data.user.handle}` }),
        data.user.bio ? el('p', { text: data.user.bio }) : null,
        el('p', {
          class: 'small muted',
          text: `${data.postCount} post${data.postCount === 1 ? '' : 's'} · joined ${new Date(data.user.createdAt).toLocaleDateString()}`,
        }),
        data.relationship.type === 'friends'
          ? el('button', {
              class: 'linkish danger',
              text: 'Remove friend',
              onclick: async () => {
                if (!confirm(`Remove ${data.user.handle} as a friend?`)) return;
                await api(`/api/friends/${data.user.handle}`, { method: 'DELETE' });
                renderProfile(handle);
              },
            })
          : null,
        data.relationship.type !== 'self'
          ? el('button', {
              class: 'linkish',
              text: data.relationship.type === 'blocked' ? 'Unblock' : 'Block',
              onclick: async () => {
                const blocked = data.relationship.type === 'blocked';
                await api(`/api/users/${data.user.handle}/block`, {
                  method: blocked ? 'DELETE' : 'POST',
                });
                renderProfile(handle);
              },
            })
          : null,
      ),
    );

    const timeline = el('div', { class: 'timeline gap-top' });
    root.append(timeline);
    const posts = await api(`/api/posts?author=${encodeURIComponent(handle)}&limit=25`);
    if (posts.restricted) {
      timeline.append(
        el('div', { class: 'empty', text: 'Posts here are visible to friends only.' }),
      );
    } else if (posts.items.length === 0) {
      timeline.append(el('div', { class: 'empty', text: 'No posts yet.' }));
    } else {
      for (const post of posts.items) timeline.append(postCard(post));
    }
  } catch (err) {
    root.append(el('div', { class: 'empty', text: err.message }));
  }
}

/* --- friends --- */

async function renderFriends() {
  const root = clear(view());
  root.append(
    setHeading('Friends', 'Mutual, by consent, both ways. There are no followers here.'),
  );

  const requests = await api('/api/friends/requests');
  if (requests.incoming.length) {
    root.append(el('h3', { text: 'Asking to be friends' }));
    const list = el('div', { class: 'people gap-bottom' });
    for (const request of requests.incoming) {
      list.append(
        personRow(
          request.user,
          el('button', {
            class: 'primary',
            text: 'Accept',
            onclick: async () => {
              await api(`/api/friends/requests/${request.id}/accept`, { method: 'POST' });
              renderFriends();
              refreshCounts();
            },
          }),
          el('button', {
            text: 'Decline',
            onclick: async () => {
              await api(`/api/friends/requests/${request.id}/decline`, { method: 'POST' });
              renderFriends();
              refreshCounts();
            },
          }),
        ),
      );
    }
    root.append(list);
  }

  if (requests.outgoing.length) {
    root.append(el('h3', { text: 'You asked' }));
    const list = el('div', { class: 'people gap-bottom' });
    for (const request of requests.outgoing) {
      list.append(
        personRow(
          request.user,
          el('button', {
            text: 'Cancel',
            onclick: async () => {
              await api(`/api/friends/requests/${request.id}`, { method: 'DELETE' });
              renderFriends();
            },
          }),
        ),
      );
    }
    root.append(list);
  }

  const { friends } = await api('/api/friends');
  root.append(el('h3', { text: `Friends (${friends.length})` }));
  const list = el('div', { class: 'people' });
  if (friends.length === 0) {
    list.append(
      el('div', { class: 'empty', text: 'No friends yet. Search for someone by name or handle.' }),
    );
  }
  for (const friend of friends) {
    list.append(
      personRow(friend, el('a', { class: 'small', href: `#/chat/${friend.handle}`, text: 'Message' })),
    );
  }
  root.append(list);
}

/* --- chat --- */

let activeChat = null;

async function renderChat(handle) {
  const root = clear(view());
  root.append(setHeading('Chat', 'Direct messages with friends. No read receipts, no typing indicators.'));

  const threads = el('div', { class: 'thread-list' });
  const panel = el('div', { class: 'card' });
  root.append(el('div', { class: 'chat-layout' }, threads, panel));

  const { conversations } = await api('/api/chat');
  const { friends } = await api('/api/friends');

  const seen = new Set(conversations.map((c) => c.partner.handle));
  const entries = [
    ...conversations,
    ...friends
      .filter((friend) => !seen.has(friend.handle))
      .map((friend) => ({ partner: friend, lastMessage: null, unread: 0 })),
  ];

  if (entries.length === 0) {
    threads.append(el('p', { class: 'small muted', text: 'Add a friend to start a conversation.' }));
  }

  for (const entry of entries) {
    threads.append(
      el(
        'button',
        {
          class: `thread-item${entry.partner.handle === handle ? ' is-active' : ''}`,
          onclick: () => {
            location.hash = `#/chat/${entry.partner.handle}`;
          },
        },
        el('span', { text: entry.partner.displayName }),
        entry.unread ? el('span', { class: 'badge', text: String(entry.unread) }) : null,
        el('span', {
          class: 'preview',
          text: entry.lastMessage ? entry.lastMessage.preview : 'No messages yet',
        }),
      ),
    );
  }

  if (!handle) {
    panel.append(el('p', { class: 'muted', text: 'Pick a conversation.' }));
    activeChat = null;
    return;
  }
  activeChat = handle;
  await openThread(handle, panel);
  refreshCounts();
}

async function openThread(handle, panel) {
  clear(panel);
  const messages = el('div', { class: 'messages' });
  const input = el('textarea', {
    rows: '2',
    placeholder: `Message ${handle}`,
    maxlength: String(state.limits.messageBody),
  });
  const send = el('button', { class: 'primary', text: 'Send' });
  const form = el('form', { class: 'stack gap-top-sm' }, input, el('div', { class: 'row' }, send));

  panel.append(el('div', { class: 'spread' }, el('h3', { text: `@${handle}` })), messages, form);

  try {
    const data = await api(`/api/chat/${encodeURIComponent(handle)}/messages`);
    if (data.items.length === 0) {
      messages.append(el('p', { class: 'small muted', text: 'No messages yet.' }));
    }
    for (const message of data.items) messages.append(bubble(message));
    messages.scrollTop = messages.scrollHeight;
  } catch (err) {
    messages.append(el('p', { class: 'error', text: err.message }));
    send.disabled = true;
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const body = input.value.trim();
    if (!body) return;
    send.disabled = true;
    try {
      const data = await api(`/api/chat/${encodeURIComponent(handle)}/messages`, {
        method: 'POST',
        body: { body },
      });
      input.value = '';
      if (data.message) messages.append(bubble(data.message));
      const notice = moderationNotice(data.moderation);
      if (notice) messages.append(notice);
      messages.scrollTop = messages.scrollHeight;
    } catch (err) {
      toast(err.message);
    } finally {
      send.disabled = false;
    }
  });
}

function bubble(message) {
  return el(
    'div',
    { class: `bubble${message.mine ? ' mine' : ''}` },
    bodyNode(message.body, ''),
    when(message.createdAt),
  );
}

/* --- settings --- */

async function renderSettings() {
  const root = clear(view());
  root.append(setHeading('You', 'Your profile, your password, and everything the filter did to your posts.'));

  const displayName = el('input', { type: 'text', value: state.me.displayName, maxlength: '60' });
  const bio = el('textarea', { rows: '3', maxlength: '400' });
  bio.value = state.me.bio ?? '';
  const profileForm = el(
    'form',
    { class: 'card stack' },
    el('h3', { text: 'Profile' }),
    el('label', {}, 'Display name', displayName),
    el('label', {}, 'Bio', bio),
    el('div', { class: 'row' }, el('button', { class: 'primary', text: 'Save' })),
  );
  profileForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    try {
      const data = await api('/api/me', {
        method: 'PATCH',
        body: { displayName: displayName.value, bio: bio.value },
      });
      state.me = { ...state.me, ...data.user };
      toast('Profile saved');
    } catch (err) {
      toast(err.message);
    }
  });
  root.append(profileForm);

  const current = el('input', { type: 'password', autocomplete: 'current-password' });
  const next = el('input', { type: 'password', autocomplete: 'new-password', minlength: '10' });
  const passwordForm = el(
    'form',
    { class: 'card stack gap-top' },
    el('h3', { text: 'Password' }),
    el('label', {}, 'Current password', current),
    el('label', {}, 'New password (10+ characters)', next),
    el('div', { class: 'row' }, el('button', { text: 'Change password' })),
  );
  passwordForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    try {
      await api('/api/me/password', {
        method: 'POST',
        body: { currentPassword: current.value, newPassword: next.value },
      });
      current.value = '';
      next.value = '';
      toast('Password changed. Other sessions were signed out.');
    } catch (err) {
      toast(err.message);
    }
  });
  root.append(passwordForm);

  const blocksCard = el('div', { class: 'card stack gap-top' }, el('h3', { text: 'Blocked' }));
  root.append(blocksCard);
  const { blocks } = await api('/api/blocks');
  if (blocks.length === 0) blocksCard.append(el('p', { class: 'small muted', text: 'Nobody.' }));
  for (const person of blocks) {
    blocksCard.append(
      personRow(
        person,
        el('button', {
          text: 'Unblock',
          onclick: async () => {
            await api(`/api/users/${person.handle}/block`, { method: 'DELETE' });
            renderSettings();
          },
        }),
      ),
    );
  }

  const modCard = el(
    'div',
    { class: 'card stack gap-top' },
    el('h3', { text: 'Filter decisions on your content' }),
    el('p', {
      class: 'small muted',
      text: 'Everything the AI filter held or blocked, with the reason it gave. You can ask for a human to look again.',
    }),
  );
  root.append(modCard);
  const { events } = await api('/api/me/moderation');
  if (events.length === 0) {
    modCard.append(el('p', { class: 'small muted', text: 'Nothing has been held or blocked.' }));
  }
  for (const event of events) {
    modCard.append(
      el(
        'div',
        { class: 'mod-item' },
        el(
          'div',
          { class: 'spread' },
          el('strong', { text: `${event.decision} · ${event.subjectType}` }),
          el('span', { class: 'small muted', text: new Date(event.createdAt).toLocaleString() }),
        ),
        event.subject ? el('div', { class: 'quote', text: event.subject.body }) : null,
        el('p', { class: 'small', text: event.rationale || 'No rationale recorded.' }),
        el(
          'div',
          { class: 'row' },
          el('span', { class: 'small muted', text: `review: ${event.reviewState}` }),
          event.reviewState === 'open'
            ? null
            : el('button', {
                text: 'Ask for review',
                onclick: async () => {
                  const note = prompt('Anything you want the moderator to know?') ?? '';
                  await api(`/api/me/moderation/${event.id}/appeal`, {
                    method: 'POST',
                    body: { note },
                  });
                  renderSettings();
                },
              }),
        ),
      ),
    );
  }
}

/* --- moderation --- */

async function renderModeration() {
  const root = clear(view());
  root.append(
    setHeading('Moderation', 'Machine-assisted, human-decided. Every automated call here is reviewable.'),
  );

  const queue = await api('/api/moderation/queue');

  root.append(el('h3', { text: `Filter decisions awaiting review (${queue.events.length})` }));
  const events = el('div', { class: 'stack gap-bottom' });
  root.append(events);
  if (queue.events.length === 0) events.append(el('div', { class: 'empty', text: 'Queue is clear.' }));

  for (const event of queue.events) {
    events.append(
      el(
        'div',
        { class: 'mod-item' },
        el(
          'div',
          { class: 'spread' },
          el('strong', { text: `${event.decision} · ${event.subjectType} · ${event.source}` }),
          el('span', { class: 'small muted', text: new Date(event.createdAt).toLocaleString() }),
        ),
        event.subject ? el('div', { class: 'quote', text: event.subject.body }) : null,
        el('p', { class: 'small', text: event.rationale }),
        event.categories.length
          ? el('p', { class: 'small muted', text: `categories: ${event.categories.join(', ')}` })
          : null,
        event.reviewerNote ? el('p', { class: 'small', text: event.reviewerNote }) : null,
        el(
          'div',
          { class: 'row' },
          ...['overturned', 'upheld', 'dismissed'].map((outcome) =>
            el('button', {
              text: { overturned: 'Publish it', upheld: 'Keep it down', dismissed: 'No action' }[outcome],
              onclick: async () => {
                await api(`/api/moderation/events/${event.id}/resolve`, {
                  method: 'POST',
                  body: { outcome },
                });
                renderModeration();
              },
            }),
          ),
        ),
      ),
    );
  }

  root.append(el('h3', { text: `Reports (${queue.reports.length})` }));
  const reports = el('div', { class: 'stack gap-bottom' });
  root.append(reports);
  if (queue.reports.length === 0) reports.append(el('div', { class: 'empty', text: 'No open reports.' }));
  for (const report of queue.reports) {
    reports.append(
      el(
        'div',
        { class: 'mod-item' },
        el('strong', { text: `${report.subjectType} reported by @${report.reporter}` }),
        el('p', { class: 'small', text: report.reason }),
        report.subject ? el('div', { class: 'quote', text: report.subject.body ?? '' }) : null,
        el(
          'div',
          { class: 'row' },
          ...['actioned', 'dismissed'].map((outcome) =>
            el('button', {
              text: outcome === 'actioned' ? 'Actioned' : 'Dismiss',
              onclick: async () => {
                await api(`/api/moderation/reports/${report.id}/resolve`, {
                  method: 'POST',
                  body: { outcome },
                });
                renderModeration();
              },
            }),
          ),
        ),
      ),
    );
  }

  const accounts = await api('/api/moderation/accounts');
  root.append(
    el('h3', { text: `Possible automated accounts (${accounts.accounts?.length ?? 0})` }),
    el('p', {
      class: 'small muted',
      text: accounts.enabled
        ? `Behavioural signals only. Queued at ${accounts.threshold}/100. Nothing is suspended without a decision here.`
        : 'Automated-account detection is switched off.',
    }),
  );
  const accountList = el('div', { class: 'stack' });
  root.append(accountList);
  for (const entry of accounts.accounts ?? []) {
    accountList.append(
      el(
        'div',
        { class: 'mod-item' },
        el(
          'div',
          { class: 'spread' },
          el('a', { href: `#/u/${entry.user.handle}`, text: `@${entry.user.handle}` }),
          el('span', { class: 'score', text: `${entry.score}/100` }),
        ),
        el(
          'ul',
          { class: 'signal-list' },
          ...entry.signals.map((signal) =>
            el('li', { text: `${signal.detail} (+${signal.points})` }),
          ),
        ),
        el(
          'div',
          { class: 'row' },
          el('button', {
            text: 'Not a bot',
            onclick: async () => {
              await api(`/api/moderation/accounts/${entry.user.handle}/resolve`, {
                method: 'POST',
                body: { outcome: 'cleared' },
              });
              renderModeration();
            },
          }),
          el('button', {
            text: 'Confirm, leave active',
            onclick: async () => {
              await api(`/api/moderation/accounts/${entry.user.handle}/resolve`, {
                method: 'POST',
                body: { outcome: 'confirmed' },
              });
              renderModeration();
            },
          }),
          el('button', {
            class: 'danger',
            text: 'Confirm and suspend',
            onclick: async () => {
              if (!confirm(`Suspend @${entry.user.handle}?`)) return;
              await api(`/api/moderation/accounts/${entry.user.handle}/resolve`, {
                method: 'POST',
                body: { outcome: 'confirmed', suspend: true },
              });
              renderModeration();
            },
          }),
        ),
      ),
    );
  }
}

async function reportSubject(subjectType, subjectId) {
  const reason = prompt('What is wrong with this?');
  if (!reason) return;
  try {
    await api('/api/reports', { method: 'POST', body: { subjectType, subjectId, reason } });
    toast('Reported. A moderator will look at it.');
  } catch (err) {
    toast(err.message);
  }
}

/* ---------------------------------------------------------------- routing */

const ROUTES = {
  feed: renderFeed,
  search: renderSearch,
  friends: renderFriends,
  chat: renderChat,
  settings: renderSettings,
  moderation: renderModeration,
  u: renderProfile,
};

function parseHash() {
  const parts = location.hash.replace(/^#\//, '').split('/');
  return { name: parts[0] || 'feed', arg: parts[1] ? decodeURIComponent(parts[1]) : null };
}

async function route() {
  if (!state.me) return;
  renderToken += 1;
  const { name, arg } = parseHash();
  const render = ROUTES[name] ?? renderFeed;
  state.route = { name, arg };

  for (const link of document.querySelectorAll('#nav a')) {
    link.classList.toggle('is-active', link.dataset.route === name);
  }

  try {
    await render(arg);
  } catch (err) {
    clear(view()).append(el('div', { class: 'empty', text: err.message }));
  }
}

/* ------------------------------------------------------------ live events */

function connectEvents() {
  if (state.events) state.events.close();
  const source = new EventSource('/api/events');
  state.events = source;

  source.addEventListener('post', (event) => {
    const { post } = JSON.parse(event.data);
    if (state.route.name !== 'feed' || !feedList) return;
    // A new post from a friend goes where it belongs in time: at the top when
    // reading newest-first, at the bottom when reading oldest-first.
    const card = postCard(post);
    if (state.feedOrder === 'newest') feedList.prepend(card);
    else feedList.append(card);
  });

  source.addEventListener('comment', (event) => {
    const { postId, comment } = JSON.parse(event.data);
    const wrap = document.querySelector(`[data-post-id="${postId}"] .comments`);
    if (!wrap || !wrap.dataset.loaded) return;
    const form = wrap.querySelector('form');
    const node = commentNode(comment);
    if (form) wrap.insertBefore(node, form);
    else wrap.append(node);
  });

  source.addEventListener('message', (event) => {
    const payload = JSON.parse(event.data);
    if (state.route.name === 'chat' && state.route.arg === payload.from?.handle) {
      const messages = document.querySelector('.messages');
      if (messages) {
        messages.append(bubble({ ...payload.message, mine: false }));
        messages.scrollTop = messages.scrollHeight;
      }
      return;
    }
    state.unreadChats += 1;
    paintBadges();
    toast(`New message from @${payload.from?.handle ?? 'a friend'}`);
  });

  source.addEventListener('friend_request', () => {
    state.pendingFriendRequests += 1;
    paintBadges();
    toast('Someone asked to be friends');
  });

  source.addEventListener('moderation', (event) => {
    const payload = JSON.parse(event.data);
    toast(
      payload.outcome === 'published'
        ? 'A moderator published your held content.'
        : 'A moderator kept your content down.',
    );
  });

  source.onerror = () => {
    // EventSource retries on its own; nothing to do but let it.
  };
}

function paintBadges() {
  const friends = document.getElementById('badge-friends');
  const chat = document.getElementById('badge-chat');
  friends.hidden = state.pendingFriendRequests === 0;
  friends.textContent = String(state.pendingFriendRequests);
  chat.hidden = state.unreadChats === 0;
  chat.textContent = String(state.unreadChats);
}

async function refreshCounts() {
  try {
    const [requests, chats] = await Promise.all([api('/api/friends/requests'), api('/api/chat')]);
    state.pendingFriendRequests = requests.incoming.length;
    state.unreadChats = chats.conversations.reduce((sum, c) => sum + (c.unread ?? 0), 0);
    paintBadges();
  } catch {
    /* not signed in */
  }
}

/* -------------------------------------------------------------- bootstrap */

function showApp() {
  document.getElementById('gate').hidden = true;
  document.getElementById('app').hidden = false;
  document.getElementById('nav-moderation').hidden = !['moderator', 'admin'].includes(state.me.role);
}

function showGate() {
  document.getElementById('app').hidden = true;
  document.getElementById('gate').hidden = false;
}

function wireGate() {
  const form = document.getElementById('gate-form');
  const errorNode = document.getElementById('gate-error');
  const submit = document.getElementById('gate-submit');
  const nameField = document.getElementById('displayname-field');
  let mode = 'signin';

  for (const tab of document.querySelectorAll('.tab')) {
    tab.addEventListener('click', () => {
      mode = tab.dataset.mode;
      for (const other of document.querySelectorAll('.tab')) {
        other.classList.toggle('is-active', other === tab);
      }
      nameField.hidden = mode !== 'register';
      submit.textContent = mode === 'register' ? 'Create account' : 'Sign in';
      form.password.autocomplete = mode === 'register' ? 'new-password' : 'current-password';
      errorNode.hidden = true;
    });
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    errorNode.hidden = true;
    submit.disabled = true;
    const payload = {
      handle: form.handle.value.trim().toLowerCase(),
      password: form.password.value,
    };
    if (mode === 'register') payload.displayName = form.displayName.value.trim() || payload.handle;
    try {
      await api(`/api/auth/${mode === 'register' ? 'register' : 'login'}`, {
        method: 'POST',
        body: payload,
      });
      form.reset();
      await boot();
    } catch (err) {
      errorNode.textContent = err.message;
      errorNode.hidden = false;
    } finally {
      submit.disabled = false;
    }
  });
}

async function boot() {
  try {
    const data = await api('/api/me');
    state.me = data.user;
    state.limits = data.config.limits;
    state.feedOrder = data.config.feedOrder;
    showApp();
    connectEvents();
    await refreshCounts();
    if (location.hash && location.hash !== '#/') {
      await route();
    } else {
      // Setting the hash fires hashchange, which renders. Don't also render here.
      location.hash = '#/feed';
    }
  } catch {
    state.me = null;
    if (state.events) state.events.close();
    showGate();
  }
}

document.getElementById('signout').addEventListener('click', async () => {
  await api('/api/auth/logout', { method: 'POST' });
  location.hash = '';
  await boot();
});

window.addEventListener('hashchange', route);
wireGate();
boot();
