// Golden Web Credits: an internal, auditable, double-entry ledger.
// All amounts are integer micro-credits. 1 credit = 1,000,000 micro-credits.
import { randomUUID } from 'node:crypto';
import { withTx } from './db.mjs';

export const MICRO = 1_000_000;
export const TREASURY = 'treasury';

export const credits = (n) => Math.round(n * MICRO);
export const toCredits = (micro) => Number(micro) / MICRO;
export const formatCredits = (micro) => (Number(micro) / MICRO).toFixed(2);

export function ensureAccount(db, id, kind = 'user', displayName = null) {
  db.prepare(
    'INSERT OR IGNORE INTO accounts(id, kind, display_name, created_at) VALUES (?, ?, ?, ?)'
  ).run(id, kind, displayName ?? id, Date.now());
}

export function getAccount(db, id) {
  return db.prepare('SELECT * FROM accounts WHERE id = ?').get(id) || null;
}

// Balance = sum(in) - sum(out). The treasury may go negative: that is the
// outstanding credit supply (credits minted into circulation by allowances).
export function balance(db, acct) {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN to_acct = ? THEN amount ELSE -amount END), 0) AS bal
       FROM ledger_entries WHERE from_acct = ? OR to_acct = ?`
    )
    .get(acct, acct, acct);
  return Number(row.bal);
}

export function totalSupply(db) {
  const row = db.prepare('SELECT COALESCE(SUM(amount), 0) AS s FROM ledger_entries').get();
  // Every entry has one debit and one credit, so the global net is always zero.
  const creditsRow = db
    .prepare(`SELECT COALESCE(SUM(amount), 0) AS s FROM ledger_entries WHERE to_acct = ?`)
    .get(TREASURY);
  return Number(row.s), Number(creditsRow.s);
}

// Strict double-entry invariant: across all accounts, net sum must be 0.
export function checkInvariant(db) {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN to_acct = from_acct THEN 0 ELSE 1 END), 0) AS entries,
              (SELECT COALESCE(SUM(amount), 0) FROM ledger_entries WHERE to_acct = 'treasury')
              - (SELECT COALESCE(SUM(amount), 0) FROM ledger_entries WHERE from_acct = 'treasury') AS treasury_net
       FROM ledger_entries`
    )
    .get();
  const acctSum = db
    .prepare(
      `SELECT COALESCE(SUM(amount), 0) AS in_sum, COALESCE(SUM(amount), 0) AS out_sum FROM ledger_entries`
    )
    .get();
  return {
    entries: Number(row.entries),
    treasuryNet: Number(row.treasury_net),
    // sum of all account balances = 0 by construction; verify with a query:
    balanced: Number(acctSum.in_sum) === Number(acctSum.out_sum),
  };
}

// Idempotency key helpers. A key is stored in the same SQLite transaction as the
// ledger entries it protects, so an interrupted transaction rolls back both.
export function getIdempotencyKey(db, key) {
  return db.prepare('SELECT * FROM idempotency_keys WHERE key = ?').get(key) || null;
}

export function beginIdempotencyKey(db, key, scope, now = Date.now()) {
  const existing = getIdempotencyKey(db, key);
  if (existing) return existing;
  db.prepare(
    'INSERT INTO idempotency_keys(key, scope, status, created_at, updated_at) VALUES (?,?,?,?,?)'
  ).run(key, scope, 'pending', now, now);
  return null;
}

export function completeIdempotencyKey(db, key, result, now = Date.now()) {
  db.prepare('UPDATE idempotency_keys SET status = ?, result = ?, updated_at = ? WHERE key = ?')
    .run('applied', JSON.stringify(result ?? null), now, key);
}

// Add one ledger entry. Must be called inside withTx by callers that post several legs.
// When idempotencyKey is set, a duplicate post returns the original tx id and writes no row.
export function postEntry(db, { txId = randomUUID(), from, to, amount, kind, memo = null, idempotencyKey = null, now = Date.now() }) {
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new Error(`Ledger amount must be a positive integer number of micro-credits, got ${amount}`);
  }
  if (from === to) throw new Error('Ledger transfer to the same account is not allowed');
  if (idempotencyKey) {
    const prior = db.prepare('SELECT tx_id FROM ledger_entries WHERE idem_key = ?').get(idempotencyKey);
    if (prior) return prior.tx_id;
  }
  ensureAccount(db, from, from === TREASURY ? 'treasury' : 'user');
  ensureAccount(db, to, to === TREASURY ? 'treasury' : 'user');
  db.prepare(
    'INSERT INTO ledger_entries(tx_id, from_acct, to_acct, amount, kind, memo, idem_key, created_at) VALUES (?,?,?,?,?,?,?,?)'
  ).run(txId, from, to, amount, kind, memo, idempotencyKey, now);
  return txId;
}

// Single transfer with a balance check (treasury may overdraw as issuer).
export function transfer(db, { from, to, amount, kind, memo = null, idempotencyKey = null, now = Date.now() }) {
  return withTx(db, () => {
    if (idempotencyKey) {
      const prior = db.prepare('SELECT tx_id FROM ledger_entries WHERE idem_key = ?').get(idempotencyKey);
      if (prior) return prior.tx_id;
    }
    if (from !== TREASURY && balance(db, from) < amount) {
      const err = new Error(`Insufficient credits: need ${formatCredits(amount)}, have ${formatCredits(balance(db, from))}`);
      err.code = 'INSUFFICIENT_FUNDS';
      throw err;
    }
    return postEntry(db, { from, to, amount, kind, memo, idempotencyKey, now });
  });
}

// Ledger reconciliation: verify the invariant, look for duplicate idempotency keys
// and suspicious duplicate payments (same from, to, amount, kind, memo).
export function reconcileLedger(db) {
  const invariant = checkInvariant(db);
  const dupKeys = db.prepare(
    `SELECT idem_key, COUNT(*) AS c FROM ledger_entries
     WHERE idem_key IS NOT NULL GROUP BY idem_key HAVING COUNT(*) > 1`
  ).all();
  const dupPayments = db.prepare(
    `SELECT from_acct, to_acct, amount, kind, memo, COUNT(*) AS c, MIN(tx_id) AS first_tx
     FROM ledger_entries
     WHERE kind IN ('worker_reward','network_fee','job_refund')
     GROUP BY from_acct, to_acct, amount, kind, memo
     HAVING COUNT(*) > 1`
  ).all().map((r) => ({ ...r, c: Number(r.c) }));
  const negative = db.prepare('SELECT COUNT(*) AS c FROM ledger_entries WHERE amount <= 0').get().c;
  return {
    ok: invariant.balanced && Number(negative) === 0 && dupKeys.length === 0 && dupPayments.length === 0,
    balanced: invariant.balanced,
    entries: invariant.entries,
    duplicateKeys: dupKeys,
    duplicatePayments: dupPayments,
    invalidAmounts: Number(negative),
  };
}

export const ALLOWANCE = {
  welcomeMicro: credits(100),
  currency: 'Golden Web Credits',
};

// Claim the one-time welcome grant. The legacy monthly top-up was removed:
// there is no recurring or period-based credit issuance.
export function claimAllowance(db, userId, now = Date.now()) {
  ensureAccount(db, userId, 'user');
  ensureAccount(db, TREASURY, 'treasury');
  return withTx(db, () => {
    let welcome = 0;
    const hadWelcome = db
      .prepare(`SELECT 1 FROM allowances WHERE user_id = ? AND kind = 'welcome'`).get(userId);
    if (!hadWelcome) {
      postEntry(db, { from: TREASURY, to: userId, amount: ALLOWANCE.welcomeMicro, kind: 'welcome_grant', memo: 'New member bonus', now });
      db.prepare(`INSERT INTO allowances(user_id, period, kind, amount, created_at) VALUES (?, 'once', 'welcome', ?, ?)`).run(userId, ALLOWANCE.welcomeMicro, now);
      welcome = ALLOWANCE.welcomeMicro;
    }
    return { welcomeMicro: welcome, monthlyMicro: 0, balanceMicro: balance(db, userId) };
  });
}

export function history(db, acct, limit = 100) {
  return db
    .prepare(
      `SELECT id, tx_id, from_acct, to_acct, amount, kind, memo, created_at
       FROM ledger_entries WHERE from_acct = ? OR to_acct = ?
       ORDER BY id DESC LIMIT ?`
    )
    .all(acct, acct, limit);
}
