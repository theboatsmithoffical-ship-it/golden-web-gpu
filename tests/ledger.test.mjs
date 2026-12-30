import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import {
  MICRO, credits, ensureAccount, balance, postEntry, transfer, claimAllowance, history,
  checkInvariant, TREASURY, ALLOWANCE,
} from '../src/ledger.mjs';
import { withTx } from '../src/db.mjs';

test('double-entry: transfer records both sides and keeps the invariant', () => {
  const db = openDb(':memory:');
  ensureAccount(db, TREASURY, 'treasury');
  ensureAccount(db, 'alice', 'user');
  const tx = transfer(db, { from: TREASURY, to: 'alice', amount: credits(50), kind: 'test_grant' });
  assert.equal(balance(db, 'alice'), credits(50));
  assert.equal(balance(db, TREASURY), -credits(50)); // treasury negative = credits issued
  const entries = db.prepare('SELECT * FROM ledger_entries WHERE tx_id = ?').all(tx);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].from_acct, TREASURY);
  assert.equal(entries[0].to_acct, 'alice');
  assert.equal(checkInvariant(db).balanced, true);
  assert.equal(history(db, 'alice').length, 1);
});

test('transfer rejects overspending for users but allows treasury issuance', () => {
  const db = openDb(':memory:');
  ensureAccount(db, 'alice', 'user');
  ensureAccount(db, 'bob', 'user');
  assert.throws(() => transfer(db, { from: 'alice', to: 'bob', amount: credits(1), kind: 'x' }), /Insufficient credits/);
  // Failed transfer leaves no ledger rows (rollback).
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM ledger_entries').get().c, 0);
  transfer(db, { from: TREASURY, to: 'alice', amount: credits(10), kind: 'grant' });
  transfer(db, { from: 'alice', to: 'bob', amount: credits(4), kind: 'pay' });
  assert.equal(balance(db, 'alice'), credits(6));
  assert.equal(balance(db, 'bob'), credits(4));
});

test('ledger rejects invalid amounts and self-transfers', () => {
  const db = openDb(':memory:');
  withTx(db, () => {
    assert.throws(() => postEntry(db, { from: 'a', to: 'b', amount: 0, kind: 'k' }), /positive integer/);
    assert.throws(() => postEntry(db, { from: 'a', to: 'b', amount: 1.5, kind: 'k' }), /positive integer/);
    assert.throws(() => postEntry(db, { from: 'a', to: 'a', amount: 5, kind: 'k' }), /same account/);
  });
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM ledger_entries').get().c, 0);
});

test('allowances: welcome bonus once, no monthly top-up, no double claim', () => {
  const db = openDb(':memory:');
  const now = Date.UTC(2026, 11, 15);
  const first = claimAllowance(db, 'alice', now);
  assert.equal(first.welcomeMicro, ALLOWANCE.welcomeMicro);
  assert.equal(first.monthlyMicro, 0);
  assert.equal(balance(db, 'alice'), ALLOWANCE.welcomeMicro);

  const second = claimAllowance(db, 'alice', now + 1000);
  assert.equal(second.welcomeMicro, 0);
  assert.equal(second.monthlyMicro, 0);
  assert.equal(balance(db, 'alice'), credits(100));

  // Spend most of the balance and claim again in later months. No top-up may be issued.
  transfer(db, { from: 'alice', to: TREASURY, amount: credits(90), kind: 'spend' });
  assert.equal(balance(db, 'alice'), credits(10));
  for (const later of [Date.UTC(2027, 0, 2), Date.UTC(2027, 1, 2), Date.UTC(2027, 5, 2)]) {
    const claim = claimAllowance(db, 'alice', later);
    assert.equal(claim.welcomeMicro, 0);
    assert.equal(claim.monthlyMicro, 0);
    assert.equal(balance(db, 'alice'), credits(10));
  }
  const monthlyEntries = db.prepare(`SELECT COUNT(*) AS c FROM ledger_entries WHERE kind = 'monthly_allowance'`).get().c;
  assert.equal(Number(monthlyEntries), 0, 'no legacy monthly allowance entries may be created');
  const allowanceRows = db.prepare(`SELECT COUNT(*) AS c FROM allowances WHERE user_id = 'alice'`).get().c;
  assert.equal(Number(allowanceRows), 1, 'only the one-time welcome grant is recorded');
  assert.equal(checkInvariant(db).balanced, true);
});

test('amounts are integer micro-credits (no floating point drift)', () => {
  const db = openDb(':memory:');
  ensureAccount(db, 'alice', 'user');
  transfer(db, { from: TREASURY, to: 'alice', amount: 333_333, kind: 'g' });
  transfer(db, { from: TREASURY, to: 'alice', amount: 333_333, kind: 'g' });
  transfer(db, { from: TREASURY, to: 'alice', amount: 333_334, kind: 'g' });
  assert.equal(balance(db, 'alice'), MICRO);
  assert.equal(balance(db, 'alice') % 1, 0);
});
