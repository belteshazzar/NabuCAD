/**
 * Invite codes and what they have spent, as one document in the service's kv. Every change reads it, works
 * out the next one and swaps it in (`kv.swap`), starting again if another request got there first: so the
 * check and the reservation are a single step that parallel requests cannot slip between, on one server or
 * several. A reservation is counted as spent from the start; settling gives back the difference. One that
 * is never settled stays spent.
 */
import { kv, crypto } from 'lamassu:platform';
import { usd } from './pricing.js';

const KEY = 'ledger';
const HOLD_MS = 15 * 60_000; // longer than the longest reply (the grant's stream_ms)
const PER_MINUTE = 30;
const AT_ONCE = 2;

const hash = (s) => crypto.sha256(s);
const periods = () => { const iso = new Date().toISOString(); return { day: iso.slice(0, 10), month: iso.slice(0, 7) }; };
const refuse = (status, reason, message) => ({ ok: false, status, reason, message });
const noCode = () => refuse(401, 'shared_code', 'This invite code is not valid. Check it in Assistant settings.');
const isPaused = () => refuse(403, 'shared_paused', 'Shared access is switched off at the moment. You can use your own API key in Assistant settings.');

/**
 * codes: id -> { hash, label, monthly, created, revoked }       spend: "<scope>|<period>" -> micro-dollars
 * holds: id -> { code, day, month, micro, at }                  recent: code id -> times of its requests in the last minute
 */
const blank = () => ({ codes: {}, spend: {}, holds: {}, recent: {}, paused: false });

async function read() {
  const seen = await kv.get(KEY);
  return seen === null ? blank() : JSON.parse(seen);
}

/** `step` changes the ledger it is given and returns what the caller is told. It may run more than once. */
async function change(step) {
  for (let tries = 0; tries < 200; tries++) {
    const seen = await kv.get(KEY);
    const ledger = seen === null ? blank() : JSON.parse(seen);
    const told = step(ledger);
    const next = JSON.stringify(ledger);
    if (next === seen || (await kv.swap(KEY, seen, next))) return told;
  }
  throw new Error('the ledger is too busy');
}

const spent = (ledger, scope, period) => ledger.spend[`${scope}|${period}`] ?? 0;
function add(ledger, scope, period, micro) {
  ledger.spend[`${scope}|${period}`] = Math.max(0, spent(ledger, scope, period) + micro);
}
function charge(ledger, code, when, micro) {
  add(ledger, code, when.month, micro); add(ledger, 'all', when.day, micro); add(ledger, 'all', when.month, micro);
}
function find(ledger, code) {
  const h = hash(code);
  for (const id of Object.keys(ledger.codes)) if (ledger.codes[id].hash === h && !ledger.codes[id].revoked) return id;
  return null;
}

/** What a code has left this month. */
export async function allowance(code) {
  const ledger = await read();
  const id = find(ledger, code);
  if (id === null) return noCode();
  const row = ledger.codes[id];
  return { ok: true, monthlyUsd: usd(row.monthly), leftUsd: usd(Math.max(0, row.monthly - spent(ledger, id, periods().month))), paused: ledger.paused };
}

/** First gate, before the request body is looked at: a valid code that is not asking too often. */
export function admit(code) {
  return change((ledger) => {
    const id = find(ledger, code);
    if (id === null) return noCode();
    if (ledger.paused) return isPaused();
    const now = Date.now();
    for (const other of Object.keys(ledger.recent)) {
      ledger.recent[other] = ledger.recent[other].filter((t) => now - t < 60_000);
      if (!ledger.recent[other].length) delete ledger.recent[other];
    }
    const times = ledger.recent[id] ?? [];
    if (times.length >= PER_MINUTE) return refuse(429, 'shared_rate', 'Too many requests with this invite code. Wait a minute and try again.');
    ledger.recent[id] = [...times, now];
    return { ok: true, id };
  });
}

/** Second gate: set the worst-case cost aside. */
export function reserve(codeId, micro, limits) {
  const hold = crypto.randomUUID();
  return change((ledger) => {
    const now = Date.now(), when = periods();
    for (const id of Object.keys(ledger.holds)) if (ledger.holds[id].at < now - HOLD_MS) delete ledger.holds[id]; // abandoned: stays counted as spent
    for (const key of Object.keys(ledger.spend)) if (key.slice(key.indexOf('|') + 1, key.indexOf('|') + 8) < when.month) delete ledger.spend[key]; // months that are over
    const row = ledger.codes[codeId];
    if (!row || row.revoked) return noCode();
    if (ledger.paused) return isPaused();
    const active = Object.keys(ledger.holds).filter((id) => ledger.holds[id].code === codeId).length;
    if (active >= AT_ONCE) return refuse(429, 'shared_rate', 'This invite code is already in use by other requests. Wait for them to finish.');
    if (spent(ledger, codeId, when.month) + micro > row.monthly) return refuse(403, 'shared_allowance', 'This invite code does not have enough left for another request this month. It renews on the 1st (UTC), or you can use your own API key in Assistant settings.');
    if (spent(ledger, 'all', when.day) + micro > limits.daily) return refuse(403, 'shared_daily', 'Shared access has reached its limit for today. Try again tomorrow (UTC), or use your own API key in Assistant settings.');
    if (spent(ledger, 'all', when.month) + micro > limits.monthly) return refuse(403, 'shared_monthly', 'Shared access has reached its limit for this month. You can use your own API key in Assistant settings.');
    ledger.holds[hold] = { code: codeId, day: when.day, month: when.month, micro, at: now };
    charge(ledger, codeId, when, micro);
    return { ok: true, hold };
  });
}

/** Replace a reservation by the real cost. Null: the cost is unknown, so the whole reservation stands. */
export function settle(holdId, micro) {
  return change((ledger) => {
    const hold = ledger.holds[holdId];
    if (!hold) return;
    delete ledger.holds[holdId];
    if (micro !== null) charge(ledger, hold.code, hold, micro - hold.micro);
  });
}

// ---- administration ----
export function createCode(label, monthly) {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789'; // 31 letters without look-alikes
  let raw = '';
  while (raw.length < 24) {
    // 32 bytes from the host's entropy: the digest of two random UUIDs, taken a byte at a time.
    const bytes = crypto.sha256(crypto.randomUUID() + crypto.randomUUID());
    for (let i = 0; i < 64 && raw.length < 24; i += 2) {
      const b = parseInt(bytes.slice(i, i + 2), 16);
      if (b < 248) raw += alphabet[b % 31]; // 248 is 8 x 31: no letter is likelier than another
    }
  }
  const code = `nabu-${raw.match(/.{6}/g).join('-')}`;
  const id = crypto.randomUUID().slice(0, 8), created = new Date().toISOString(), h = hash(code);
  return change((ledger) => {
    ledger.codes[id] = { hash: h, label, monthly, created, revoked: false };
    return { id, label, monthlyUsd: usd(monthly), code }; // only its hash is kept: this is the one time it can be seen
  });
}
export function revokeCode(id) {
  return change((ledger) => {
    if (!Object.hasOwn(ledger.codes, id)) return false;
    ledger.codes[id].revoked = true;
    return true;
  });
}
export function setPaused(on) { return change((ledger) => { ledger.paused = on; }); }
export async function report() {
  const ledger = await read(), when = periods();
  return {
    paused: ledger.paused, todayUsd: usd(spent(ledger, 'all', when.day)), monthUsd: usd(spent(ledger, 'all', when.month)),
    codes: Object.keys(ledger.codes).map((id) => ({ id, ...ledger.codes[id] })).sort((a, b) => (a.created < b.created ? -1 : a.created > b.created ? 1 : 0)).map((c) => ({
      id: c.id, label: c.label, created: c.created.slice(0, 10), revoked: c.revoked, monthlyUsd: usd(c.monthly), spentUsd: usd(spent(ledger, c.id, when.month)),
    })),
  };
}
