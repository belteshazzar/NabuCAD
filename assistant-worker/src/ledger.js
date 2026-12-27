import { DurableObject } from 'cloudflare:workers';
import { usd } from './pricing.js';

const HOLD_MS = 15 * 60_000;
const PER_MINUTE = 30;
const AT_ONCE = 2;

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const hash = async (s) => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
const periods = (now = new Date()) => ({ day: now.toISOString().slice(0, 10), month: now.toISOString().slice(0, 7) });
const refuse = (status, reason, message) => ({ ok: false, status, reason, message });

/**
 * Invite codes and what they have spent. One instance serves every request, so the check and the
 * reservation are a single step that parallel requests cannot slip between. A reservation is counted as
 * spent from the start; settling gives back the difference. One that is never settled stays spent.
 */
export class Ledger extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.recent = new Map(); // code id -> times of its requests in the last minute
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS codes (id TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL, label TEXT NOT NULL, monthly INTEGER NOT NULL, created TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS spend (scope TEXT NOT NULL, period TEXT NOT NULL, micro INTEGER NOT NULL, PRIMARY KEY (scope, period));
      CREATE TABLE IF NOT EXISTS holds (id TEXT PRIMARY KEY, code TEXT NOT NULL, day TEXT NOT NULL, month TEXT NOT NULL, micro INTEGER NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS flags (name TEXT PRIMARY KEY, value TEXT NOT NULL);`);
  }

  spent(scope, period) { return this.sql.exec('SELECT micro FROM spend WHERE scope = ? AND period = ?', scope, period).toArray()[0]?.micro ?? 0; }
  add(scope, period, micro) {
    this.sql.exec('INSERT INTO spend VALUES (?1, ?2, MAX(0, ?3)) ON CONFLICT DO UPDATE SET micro = MAX(0, micro + ?3)', scope, period, micro);
  }
  charge(code, { day, month }, micro) {
    this.add(code, month, micro); this.add('all', day, micro); this.add('all', month, micro);
  }
  paused() { return this.sql.exec("SELECT value FROM flags WHERE name = 'paused'").toArray()[0]?.value === '1'; }

  async find(code) { return this.lookup(await hash(code)); }
  lookup(codeHash) { return this.sql.exec('SELECT * FROM codes WHERE hash = ? AND revoked = 0', codeHash).toArray()[0]; }

  /** What a code has left this month. */
  async allowance(code) {
    const row = await this.find(code);
    if (!row) return refuse(401, 'shared_code', 'This invite code is not valid. Check it in Assistant settings.');
    return { ok: true, monthlyUsd: usd(row.monthly), leftUsd: usd(Math.max(0, row.monthly - this.spent(row.id, periods().month))), paused: this.paused() };
  }

  /** First gate, before the request body is read: a valid code that is not asking too often. */
  async admit(code) {
    const row = await this.find(code);
    if (!row) return refuse(401, 'shared_code', 'This invite code is not valid. Check it in Assistant settings.');
    if (this.paused()) return refuse(403, 'shared_paused', 'Shared access is switched off at the moment. You can use your own API key in Assistant settings.');
    const now = Date.now();
    const times = (this.recent.get(row.id) ?? []).filter((t) => now - t < 60_000);
    if (times.length >= PER_MINUTE) return refuse(429, 'shared_rate', 'Too many requests with this invite code. Wait a minute and try again.');
    this.recent.set(row.id, [...times, now]);
    return { ok: true, id: row.id };
  }

  /** Second gate: set the worst-case cost aside. No awaits, so nothing can run in between. */
  reserve(codeId, micro, limits) {
    const now = Date.now();
    this.sql.exec('DELETE FROM holds WHERE at < ?', now - HOLD_MS); // abandoned: stays counted as spent
    const row = this.sql.exec('SELECT * FROM codes WHERE id = ? AND revoked = 0', codeId).toArray()[0];
    if (!row) return refuse(401, 'shared_code', 'This invite code is not valid. Check it in Assistant settings.');
    if (this.paused()) return refuse(403, 'shared_paused', 'Shared access is switched off at the moment. You can use your own API key in Assistant settings.');
    const when = periods();
    const active = this.sql.exec('SELECT COUNT(*) AS n FROM holds WHERE code = ?', codeId).one().n;
    if (active >= AT_ONCE) return refuse(429, 'shared_rate', 'This invite code is already in use by other requests. Wait for them to finish.');
    if (this.spent(codeId, when.month) + micro > row.monthly) return refuse(403, 'shared_allowance', 'This invite code does not have enough left for another request this month. It renews on the 1st (UTC), or you can use your own API key in Assistant settings.');
    if (this.spent('all', when.day) + micro > limits.daily) return refuse(403, 'shared_daily', 'Shared access has reached its limit for today. Try again tomorrow (UTC), or use your own API key in Assistant settings.');
    if (this.spent('all', when.month) + micro > limits.monthly) return refuse(403, 'shared_monthly', 'Shared access has reached its limit for this month. You can use your own API key in Assistant settings.');
    const id = crypto.randomUUID();
    this.sql.exec('INSERT INTO holds VALUES (?, ?, ?, ?, ?, ?)', id, codeId, when.day, when.month, micro, now);
    this.charge(codeId, when, micro);
    return { ok: true, hold: id };
  }

  /** Replace a reservation by the real cost. Null: the cost is unknown, so the whole reservation stands. */
  settle(holdId, micro) {
    const hold = this.sql.exec('SELECT * FROM holds WHERE id = ?', holdId).toArray()[0];
    if (!hold) return;
    this.sql.exec('DELETE FROM holds WHERE id = ?', holdId);
    if (micro !== null) this.charge(hold.code, hold, micro - hold.micro);
  }

  // ---- administration ----
  async createCode(label, monthly) {
    const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789'; // 31 letters without look-alikes
    let raw = '';
    while (raw.length < 24) for (const b of crypto.getRandomValues(new Uint8Array(32))) if (b < 248 && raw.length < 24) raw += alphabet[b % 31];
    const code = `nabu-${raw.match(/.{6}/g).join('-')}`;
    const id = crypto.randomUUID().slice(0, 8);
    this.sql.exec('INSERT INTO codes (id, hash, label, monthly, created) VALUES (?, ?, ?, ?, ?)', id, await hash(code), label, monthly, new Date().toISOString());
    return { id, label, monthlyUsd: usd(monthly), code }; // only its hash is kept: this is the one time it can be seen
  }
  revokeCode(id) { return this.sql.exec('UPDATE codes SET revoked = 1 WHERE id = ? RETURNING id', id).toArray().length > 0; }
  setPaused(on) { this.sql.exec("INSERT INTO flags VALUES ('paused', ?1) ON CONFLICT DO UPDATE SET value = ?1", on ? '1' : '0'); }
  report() {
    const { day, month } = periods();
    return {
      paused: this.paused(), todayUsd: usd(this.spent('all', day)), monthUsd: usd(this.spent('all', month)),
      codes: this.sql.exec('SELECT * FROM codes ORDER BY created').toArray().map((c) => ({
        id: c.id, label: c.label, created: c.created.slice(0, 10), revoked: !!c.revoked, monthlyUsd: usd(c.monthly), spentUsd: usd(this.spent(c.id, month)),
      })),
    };
  }
}
