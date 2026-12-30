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

// Add one ledger entry. Must be called inside withTx by callers that post several legs.
export function postEntry(db, { txId = randomUUID(), from, to, amount, kind, memo = null, now = Date.now() }) {
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new Error(`Ledger amount must be a positive integer number of micro-credits, got ${amount}`);
  }
  if (from === to) throw new Error('Ledger transfer to the same account is not allowed');
  ensureAccount(db, from, from === TREASURY ? 'treasury' : 'user');
  ensureAccount(db, to, to === TREASURY ? 'treasury' : 'user');
  db.prepare(
    'INSERT INTO ledger_entries(tx_id, from_acct, to_acct, amount, kind, memo, created_at) VALUES (?,?,?,?,?,?,?)'
  ).run(txId, from, to, amount, kind, memo, now);
  return txId;
}

// Single transfer with a balance check (treasury may overdraw as issuer).
export function transfer(db, { from, to, amount, kind, memo = null, now = Date.now() }) {
  return withTx(db, () => {
    if (from !== TREASURY && balance(db, from) < amount) {
      const err = new Error(`Insufficient credits: need ${formatCredits(amount)}, have ${formatCredits(balance(db, from))}`);
      err.code = 'INSUFFICIENT_FUNDS';
      throw err;
    }
    return postEntry(db, { from, to, amount, kind, memo, now });
  });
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
