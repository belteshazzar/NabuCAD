/**
 * NabuCAD shared assistant: lets people with an invite code use the assistant on the owner's Claude API
 * credit. See README.md. Conversations are passed on, never logged or stored.
 *
 * Runs on lamassu-web as the service `assistant`, so its routes are under /assistant. It is written in the
 * subset of JavaScript that engine runs (no classes, no typed arrays, no instanceof), and calls the Claude
 * API with `fetch`, as the SDK does not run there.
 */
import { fetch, secrets, env, log, sleep, crypto } from 'lamassu:platform';
import contract from './contract.js';
import { cleanMessages, rejected } from './conversation.js';
import { PRICES, meter, costOf, worstCase } from './pricing.js';
import * as ledger from './ledger.js';

const ALLOWED_ORIGINS = ['https://belteshazzar.github.io'];
const DAILY_USD = 3; // for everyone together, UTC days and months
const MONTHLY_USD = 20;
const MAX_BODY = 6 * 1024 * 1024;
const MAX_INPUT_TOKENS = 100_000;
const MAX_TOKENS = 16_000;
const CODE_RE = /^nabu(-[a-z2-9]{6}){4}$/;
const API_VERSION = '2026-10-21';
const BETAS = 'server-side-fallback-2026-07-01,thinking-binding-controls-2026-08-01';

// Only a test sets these: a tenant's service on lamassu-web has no env, so production gets the values above.
const API = (env.get('ANTHROPIC_BASE_URL') || 'https://api.anthropic.com').replace(/\/+$/, '');
const ORIGINS = env.get('ALLOWED_ORIGINS') ? env.get('ALLOWED_ORIGINS').split(',') : ALLOWED_ORIGINS;
const microOf = (value) => { const n = Number(value); return Number.isFinite(n) && n > 0 ? Math.round(n * 1e6) : 0; }; // a bad setting means no spending
const DRAIN_MS = Number(env.get('DRAIN_MS')) || 25_000; // how long to wait for the final token count after the reader has gone
const LIMITS = { daily: microOf(env.get('DAILY_USD') || DAILY_USD), monthly: microOf(env.get('MONTHLY_USD') || MONTHLY_USD) };

const json = (status, body, headers) => ({ status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...(headers || {}) }, body: JSON.stringify(body) });
const failure = (status, type, message, headers) => json(status, { type: 'error', error: { type, message } }, headers);
const refused = (r, cors) => failure(r.status, r.reason, r.message, { ...cors, ...(r.status === 429 ? { 'retry-after': '10' } : {}) });
const bearer = (req) => /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
const invalidCode = { ok: false, status: 401, reason: 'shared_code', message: 'This invite code is not valid. Check it in Assistant settings.' };

export default async function assistant(req) {
  const path = req.path.replace(/^\/[^/]+/, '') || '/'; // without the service's own name
  if (path.startsWith('/admin/')) return admin(req, path);

  const origin = req.headers.origin ?? '';
  const cors = ORIGINS.includes(origin)
    ? { 'access-control-allow-origin': origin, vary: 'origin', 'access-control-expose-headers': 'retry-after' } : { vary: 'origin' };
  if (req.method === 'OPTIONS') {
    return { status: 204, headers: {
      ...cors, 'access-control-allow-methods': 'GET, POST', 'access-control-max-age': '7200',
      'access-control-allow-headers': req.headers['access-control-request-headers'] ?? 'authorization, content-type',
    } };
  }
  try {
    const code = bearer(req);
    if (path === '/v1/allowance' && req.method === 'GET') {
      const left = CODE_RE.test(code) ? await ledger.allowance(code) : invalidCode;
      return left.ok ? json(200, left, cors) : refused(left, cors);
    }
    if (path === '/v1/messages' && req.method === 'POST') return await messages(req, code, cors);
    return failure(404, 'not_found_error', 'Not found', cors);
  } catch (err) {
    if (err && err.rejected) return failure(400, 'shared_request', `The shared assistant can't use this conversation: ${err.message}. Start a new chat and try again.`, cors);
    log('request failed', String(err && err.name));
    return failure(500, 'shared_error', 'The shared assistant had a problem. Try again in a moment.', cors);
  }
}

/** The platform has read the body already, and refuses one past the service's own limit before this runs. */
function readBody(req) {
  if (+(req.headers['content-length'] ?? 0) > MAX_BODY || req.body.length > MAX_BODY) throw rejected('it is too large');
  try { return JSON.parse(req.body); } catch { throw rejected('it could not be read'); }
}

/** A call to the Claude API, with the headers its SDK sends. */
function claude(path, key, beta, body, stream) {
  return fetch(`${API}${path}?beta=true`, {
    method: 'POST', stream,
    headers: { authorization: `Bearer ${key}`, 'anthropic-version': API_VERSION, 'anthropic-beta': beta, 'content-type': 'application/json', accept: 'application/json' },
    body,
  });
}

async function messages(req, code, cors) {
  const admitted = CODE_RE.test(code) ? await ledger.admit(code) : invalidCode;
  if (!admitted.ok) return refused(admitted, cors);
  const price = PRICES[contract.model];
  if (!price) throw new Error('no price for the model');
  const key = await secrets.get('ANTHROPIC_API_KEY');
  if (!key) return failure(503, 'shared_unavailable', 'Shared access is not available at the moment. You can use your own API key in Assistant settings.', cors);

  const body = readBody(req);
  if (body?.stream !== true) throw rejected('replies must be streamed');
  // A conversation can be megabytes, so it is written out once: the request to count it is the prompt, and
  // the request to answer it is the same text with three fields more.
  const prompt = JSON.stringify({
    model: contract.model,
    system: [{ type: 'text', text: contract.system, cache_control: { type: 'ephemeral' } }],
    tools: contract.tools,
    thinking: { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } }, // chats started on another key or an older prompt still work
    output_config: { effort: contract.effort },
    messages: cleanMessages(body.messages),
  });

  let count;
  try {
    const counted = await claude('/v1/messages/count_tokens', key, `${BETAS},token-counting-2024-11-01`, prompt, false);
    if (!counted.ok) return upstreamFailure(counted.status, cors);
    count = counted.json().input_tokens;
  } catch (err) { return upstreamFailure(0, cors); }
  if (!(count <= MAX_INPUT_TOKENS)) return failure(413, 'shared_too_long', 'This conversation is too long for shared access. Start a new chat, or use your own API key in Assistant settings.', cors);

  const reserved = await ledger.reserve(admitted.id, worstCase(price, count, MAX_TOKENS), LIMITS);
  if (!reserved.ok) return refused(reserved, cors);

  let up;
  try {
    up = await claude('/v1/messages', key, BETAS, `${prompt.slice(0, -1)},"max_tokens":${MAX_TOKENS},"cache_control":{"type":"ephemeral"},"stream":true}`, true);
  } catch (err) {
    await ledger.settle(reserved.hold, null); // a lost connection might be billed
    return upstreamFailure(0, cors);
  }
  if (!up.ok) {
    up.cancel();
    await ledger.settle(reserved.hold, 0); // an error reply is not billed
    return upstreamFailure(up.status, cors);
  }
  return {
    headers: { ...cors, 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store' },
    stream: (out) => relay(up, out, reserved.hold, price),
  };
}

/**
 * Copy the stream to the app while metering it, then settle. If the app hangs up, read on for a while to
 * learn the real cost. A hang-up is learned from the next write, which Claude's pings make sure there is.
 */
async function relay(up, out, hold, price) {
  const used = meter(), late = {};
  let gone = null, broke = null; // gone: once the app has hung up, a promise of `late` when the wait is over
  try {
    for (;;) {
      let piece;
      if (gone) {
        const next = up.read();
        piece = await Promise.race([next, gone]);
        if (piece === late) { next.catch(() => {}); up.cancel(); break; }
      } else piece = await up.read();
      if (piece === null) break;
      used.feed(piece);
      if (gone) continue;
      try { await out.write(piece); } catch (err) {
        if (!(err && err.name === 'CallerGone')) throw err;
        gone = sleep(DRAIN_MS).then(() => late);
      }
    }
  } catch (err) {
    broke = err;
    log('stream broke', String(err && err.name));
    try { up.cancel(); } catch { /* it had ended */ }
  }
  await ledger.settle(hold, used.usage ? costOf(price, used.usage) : null);
  if (broke && !gone) throw broke; // the reply is cut short, and the app is told so
}

/** Never pass on the API's own words about the account behind the key. */
function upstreamFailure(status, cors) {
  log('claude api', status);
  if (status === 429 || status === 529) return failure(status, 'shared_busy', 'Claude is busy at the moment. Try again shortly.', cors);
  if (status === 413) return failure(413, 'shared_too_long', 'This conversation is too long for shared access. Start a new chat.', cors);
  if (status === 400) return failure(400, 'shared_request', 'Claude could not accept this request. Start a new chat; if it keeps happening, shared access may be out of credit.', cors);
  return failure(503, 'shared_unavailable', 'Shared access is not available at the moment. You can use your own API key in Assistant settings.', cors);
}

/** Used by scripts/invites.mjs. No CORS headers: browsers have no business here. */
async function admin(req, path) {
  const token = await secrets.get('ADMIN_TOKEN');
  if (!token || token.length < 32) return failure(503, 'admin', 'ADMIN_TOKEN is not set, or is shorter than 32 characters');
  if (crypto.sha256(bearer(req)) !== crypto.sha256(token)) return failure(401, 'admin', 'Wrong admin token'); // digests, so the comparison tells nothing about the token
  const route = `${req.method} ${path}`;
  if (route === 'GET /admin/report') return json(200, await ledger.report());
  let body = {};
  try { body = JSON.parse(req.body) || {}; } catch { /* nothing sent */ }
  if (route === 'POST /admin/create') {
    const monthly = microOf(body.monthlyUsd);
    if (typeof body.label !== 'string' || !body.label.trim() || !monthly) return failure(400, 'admin', 'label and monthlyUsd are needed');
    return json(200, await ledger.createCode(body.label.trim().slice(0, 80), monthly));
  }
  if (route === 'POST /admin/revoke') return (await ledger.revokeCode(String(body.id))) ? json(200, { ok: true }) : failure(404, 'admin', 'No code with that id');
  if (route === 'POST /admin/pause') { await ledger.setPaused(body.paused === true); return json(200, { paused: body.paused === true }); }
  return failure(404, 'admin', 'Not found');
}
