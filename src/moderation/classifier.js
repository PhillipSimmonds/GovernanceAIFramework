import Anthropic from '@anthropic-ai/sdk';
import config from '../config.js';
import { CATEGORIES } from './heuristics.js';

// The model pass of the AI filter. It answers one question — should this be
// published, held for a human, or blocked — and it has to answer in a fixed
// shape so the rest of the system never has to parse prose.

const SYSTEM_PROMPT = `You are the content filter for PlainSquare, a small social network where people post to a friends-only, strictly chronological feed. There is no algorithmic amplification here: nothing you allow will be boosted to strangers.

Decide one of three verdicts for the content you are given:

- "allow": ordinary conversation. This is the default and should be the overwhelming majority of your verdicts. Rudeness, profanity, arguments, dark humour, venting, strong political opinions, and discussion of difficult topics are all allowed.
- "hold": plausibly violating but genuinely ambiguous, or context-dependent enough that a person should look at it. Held content is hidden from other people until a human moderator reviews it, so use this when getting it wrong in either direction would be costly.
- "block": clearly and unambiguously violating. Reserve this for content whose harm does not depend on context.

Block only these:
- Credible threats of violence against a person or group.
- Sexual content involving minors, in any form.
- Content that encourages or instructs someone toward suicide or self-harm.
- Targeted harassment campaigns, doxxing (publishing someone's private identifying information), or non-consensual intimate imagery.
- Malware, credential phishing, or fraud with clear intent to steal.

Do not block or hold on the basis of: political viewpoint, criticism of powerful people or institutions, offensive-but-not-threatening speech, disagreement with any consensus, discussion of illegal acts in the abstract, or fiction clearly presented as fiction. A person describing their own distress is asking for support, not violating a rule — allow it.

Weigh the surface: a direct message between two friends is a private conversation and deserves more latitude than a post. Judge the content in front of you, not the person who wrote it.

Give a rationale of one short sentence that a moderator — and, on appeal, the author — could read.`;

const RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['allow', 'hold', 'block'] },
    categories: {
      type: 'array',
      items: { type: 'string', enum: CATEGORIES },
    },
    rationale: { type: 'string' },
    confidence: { type: 'string', enum: ['low', 'medium', 'high'] },
  },
  required: ['verdict', 'categories', 'rationale', 'confidence'],
  additionalProperties: false,
};

let client = null;
let fallbacksSupported = true;

function getClient() {
  if (client) return client;
  if (!config.moderation.apiKey) return null;
  client = new Anthropic({ apiKey: config.moderation.apiKey });
  return client;
}

/** Test seam: swap in a stub client, or null to reset. */
export function setClient(stub) {
  client = stub;
}

export function isConfigured() {
  return Boolean(config.moderation.enabled && (config.moderation.apiKey || client));
}

function buildRequest(surface, text, withFallbacks) {
  const request = {
    model: config.moderation.model,
    max_tokens: 1024,
    system: SYSTEM_PROMPT,
    output_config: {
      effort: config.moderation.effort,
      format: { type: 'json_schema', schema: RESPONSE_SCHEMA },
    },
    messages: [
      {
        role: 'user',
        content: `Surface: ${surface}\n\n<content>\n${text}\n</content>`,
      },
    ],
  };
  if (withFallbacks) {
    request.betas = ['server-side-fallback-2026-07-01'];
    request.fallbacks = 'default';
  }
  return request;
}

function extractJson(message) {
  for (const block of message.content ?? []) {
    if (block.type === 'text' && block.text) return JSON.parse(block.text);
  }
  throw new Error('Filter response contained no text block');
}

/**
 * Ask the model for a verdict.
 *
 * @returns {Promise<{verdict: string, categories: string[], rationale: string,
 *   confidence: string, model: string, latencyMs: number}>}
 * @throws if the model is unreachable, times out, or declines — callers must
 *   have a fallback path, because the filter failing is not the author's fault.
 */
export async function classify({ surface, text }) {
  const anthropic = getClient();
  if (!anthropic) throw new Error('AI filter is not configured');

  const startedAt = Date.now();
  let message;
  try {
    message = await anthropic.beta.messages.create(
      buildRequest(surface, text, fallbacksSupported),
      { timeout: config.moderation.timeoutMs },
    );
  } catch (err) {
    // Server-side fallback routing is a beta an account may not have. Losing it
    // costs us a rescue path on refusals, not the filter itself.
    if (fallbacksSupported && isBetaRejection(err)) {
      fallbacksSupported = false;
      message = await anthropic.beta.messages.create(buildRequest(surface, text, false), {
        timeout: config.moderation.timeoutMs,
      });
    } else {
      throw err;
    }
  }

  if (message.stop_reason === 'refusal') {
    // The safety classifiers declined to look at it. That is a signal in itself,
    // but not a verdict — hand it to a person.
    const err = new Error('Filter declined to classify this content');
    err.code = 'filter_refusal';
    throw err;
  }

  const parsed = extractJson(message);
  return {
    verdict: parsed.verdict,
    categories: Array.isArray(parsed.categories) ? parsed.categories : [],
    rationale: String(parsed.rationale ?? '').slice(0, 500),
    confidence: parsed.confidence ?? 'medium',
    model: message.model ?? config.moderation.model,
    latencyMs: Date.now() - startedAt,
  };
}

function isBetaRejection(err) {
  if (err?.status !== 400) return false;
  const text = JSON.stringify(err?.error ?? err?.message ?? '').toLowerCase();
  return text.includes('fallback') || text.includes('beta');
}
