// Cheap, deterministic checks that run on every piece of content before the
// model does. They catch the mechanical stuff — flooding, link spam, mention
// sprays — so the model pass is only asked about things that need judgement.

const LINK_RE = /\bhttps?:\/\/\S+/gi;
const MENTION_RE = /@[a-z0-9_]{3,24}/gi;
const REPEATED_CHAR_RE = /(.)\1{29,}/;
const INVISIBLE_RE = /[​-‏‪-‮⁠-⁯﻿]/g;

const SCAM_PATTERNS = [
  /\b(free|double|10x)\s+(crypto|bitcoin|btc|eth|usdt)\b/i,
  /\bseed\s*phrase\b/i,
  /\bwallet\s+(validation|verification|sync)\b/i,
  /\bclaim\s+your\s+(airdrop|prize|reward)\b/i,
  /\bdm\s+me\s+to\s+(earn|invest|make)\b.*\$/i,
];

export function normalise(text) {
  return String(text ?? '')
    .replace(INVISIBLE_RE, '')
    .replace(/\r\n/g, '\n')
    .trim();
}

/** A stable key for "the same thing posted again", ignoring cosmetic edits. */
export function contentFingerprint(text) {
  return normalise(text)
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, '<link>')
    .replace(/[^\p{L}\p{N}\s<>]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * @returns {{decision: 'allow'|'hold'|'block', categories: string[], reasons: string[]}}
 */
export function screen(text) {
  const value = normalise(text);
  const categories = new Set();
  const reasons = [];
  let decision = 'allow';

  const raise = (level) => {
    if (level === 'block') decision = 'block';
    else if (decision === 'allow') decision = 'hold';
  };

  const links = value.match(LINK_RE) ?? [];
  const mentions = value.match(MENTION_RE) ?? [];
  const words = value.split(/\s+/).filter(Boolean);
  const invisibleCount = (String(text ?? '').match(INVISIBLE_RE) ?? []).length;

  if (links.length > 5) {
    categories.add('spam');
    reasons.push(`${links.length} links in one post`);
    raise('hold');
  }

  if (links.length >= 2 && words.length < links.length * 4) {
    categories.add('spam');
    reasons.push('almost entirely links');
    raise('hold');
  }

  if (mentions.length > 12) {
    categories.add('spam');
    reasons.push(`${mentions.length} mentions in one post`);
    raise('hold');
  }

  if (REPEATED_CHAR_RE.test(value)) {
    categories.add('flooding');
    reasons.push('long run of a repeated character');
    raise('hold');
  }

  const letters = value.replace(/[^\p{L}]/gu, '');
  if (letters.length > 200 && letters === letters.toUpperCase()) {
    categories.add('flooding');
    reasons.push('long all-caps text');
    raise('hold');
  }

  if (invisibleCount > 8) {
    categories.add('obfuscation');
    reasons.push('hidden control characters');
    raise('hold');
  }

  for (const pattern of SCAM_PATTERNS) {
    if (pattern.test(value)) {
      categories.add('scam');
      reasons.push('matches a known scam phrasing');
      raise('hold');
      break;
    }
  }

  return { decision, categories: [...categories], reasons };
}

export const CATEGORIES = [
  'harassment',
  'threats',
  'hate',
  'sexual_content',
  'child_safety',
  'self_harm',
  'violence',
  'scam',
  'spam',
  'flooding',
  'obfuscation',
  'malware',
];
