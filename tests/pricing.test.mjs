import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  demandFromRatio, quote, CATEGORY_BASE, DEMAND_BANDS, verificationFactor, MAX_MULTIPLIER, MIN_MULTIPLIER,
  REWARD_POOL_SHARE, NETWORK_SHARE, allocationForUnit, rewardShares,
} from '../src/pricing.mjs';

test('demand bands follow the documented multipliers', () => {
  assert.equal(demandFromRatio(0, 10).level, 'low');
  assert.equal(demandFromRatio(0, 10).multiplier, 0.75);
  assert.equal(demandFromRatio(3, 10).level, 'normal');
  assert.equal(demandFromRatio(3, 10).multiplier, 1.0);
  assert.equal(demandFromRatio(8, 10).level, 'high');
  assert.equal(demandFromRatio(8, 10).multiplier, 1.5);
  assert.equal(demandFromRatio(20, 10).level, 'peak');
  assert.equal(demandFromRatio(20, 10).multiplier, 2.0);
  // No workers and no work => low, never a division error.
  assert.equal(demandFromRatio(0, 0).level, 'low');
  // Bands are ordered and capped.
  assert.equal(DEMAND_BANDS[DEMAND_BANDS.length - 1].multiplier, MAX_MULTIPLIER);
  assert.equal(Math.min(...DEMAND_BANDS.map((b) => b.multiplier)), MIN_MULTIPLIER);
});

test('quote: base price times demand, hardware, priority and complexity', () => {
  const demand = demandFromRatio(0, 10); // low, 0.75x
  const q = quote({ category: 'compute', units: 1, demand });
  const base = CATEGORY_BASE.compute.micro;
  assert.equal(q.replicas, 2);
  assert.equal(q.unitPrice, Math.round(base * 0.75));
  assert.equal(q.costPerUnit, Math.round(q.unitPrice * verificationFactor(2)));
  const expectedPool = allocationForUnit(q.costPerUnit).rewardPool;
  assert.equal(q.rewardPoolPerUnit, expectedPool);
  assert.equal(q.rewardPerReplica, Math.floor(expectedPool / q.replicas));
  assert.equal(q.total, q.costPerUnit);
  assert.ok(q.feePerUnit > 0, 'network allocation must be positive');
  assert.equal(q.feePerUnit, allocationForUnit(q.costPerUnit).networkAllocation);
  assert.equal(q.providerShare, 0.85);

  const big = quote({ category: 'compute', units: 4, demand });
  assert.equal(big.total, q.total * 4);

  const gpu = quote({ category: 'inference', units: 1, hardware: 'gpu', demand });
  const cpu = quote({ category: 'inference', units: 1, hardware: 'cpu', demand });
  assert.equal(gpu.unitPrice, cpu.unitPrice * 2);
  assert.equal(gpu.replicas, 1);

  const high = quote({ category: 'compute', units: 1, priority: 'high', demand });
  assert.equal(high.unitPrice, Math.round(q.unitPrice * 1.5));

  const complex = quote({ category: 'compute', units: 1, complexity: 2, demand });
  assert.equal(complex.unitPrice, q.unitPrice * 2);
});

test('quote: extra replicas increase requester cost and stay solvent for the treasury', () => {
  const demand = demandFromRatio(0, 10);
  const one = quote({ category: 'compute', units: 1, replicas: 1, demand });
  const two = quote({ category: 'compute', units: 1, replicas: 2, demand });
  const three = quote({ category: 'compute', units: 1, replicas: 3, demand });
  assert.ok(two.total > one.total);
  assert.ok(three.total > two.total);
  for (const q of [one, two, three, quote({ category: 'inference', units: 1, demand }), quote({ category: 'hash', units: 1, demand })]) {
    assert.ok(q.feePerUnit >= 0, `fee must be >= 0 for ${q.category} replicas=${q.replicas}`);
    assert.ok(q.rewardPerReplica > 0);
    assert.equal(q.rewardPoolPerUnit + q.feePerUnit, q.costPerUnit);
    assert.equal(q.feePerUnit, q.networkAllocationPerUnit);
    assert.equal(q.rewardPoolPerUnit, Math.floor(q.costPerUnit * 0.85));
    assert.equal(q.rewardPerReplica, Math.floor(q.rewardPoolPerUnit / q.replicas));
  }
  // Peak demand doubles the normal price.
  const peak = demandFromRatio(100, 10);
  const normal = demandFromRatio(1, 10);
  const qp = quote({ category: 'compute', units: 1, demand: peak });
  const qn = quote({ category: 'compute', units: 1, demand: normal });
  assert.ok(qp.unitPrice > qn.unitPrice);
  assert.equal(qp.demand.multiplier, 2.0);
});

test('allocation: exact 85/15 split and equal verified-replica shares with integer remainder', () => {
  assert.equal(REWARD_POOL_SHARE, 0.85);
  assert.ok(Math.abs(NETWORK_SHARE - 0.15) < 1e-12);
  const demand = demandFromRatio(0, 10);
  for (let r = 1; r <= 5; r++) {
    const q = quote({ category: 'compute', units: 1, replicas: r, demand });
    assert.equal(q.costPerUnit, Math.round(q.unitPrice * (1 + 0.9 * (r - 1))));
    assert.equal(q.feePerUnit, q.costPerUnit - q.rewardPoolPerUnit);
    assert.ok(Math.abs(q.rewardPoolPerUnit / q.costPerUnit - 0.85) < 1e-9, `worker pool must be 85% at r=${r}`);
    assert.ok(Math.abs(q.feePerUnit / q.costPerUnit - 0.15) < 1e-9, `network share must be 15% at r=${r}`);
    const shares = rewardShares(q.rewardPoolPerUnit, r);
    assert.equal(shares.reduce((a, b) => a + b, 0), q.rewardPoolPerUnit);
    assert.ok(Math.max(...shares) - Math.min(...shares) <= 1);
  }
  const odd = allocationForUnit(1_000_003);
  assert.equal(odd.rewardPool, 850_002);
  assert.equal(odd.networkAllocation, 150_001);
  const shares = rewardShares(odd.rewardPool, 5);
  assert.equal(shares.reduce((a, b) => a + b, 0), 850_002);
  assert.deepEqual(shares, [170_001, 170_001, 170_000, 170_000, 170_000]);
  assert.throws(() => rewardShares(100, 0), /verifiedCount/);
});

test('quote: rejects invalid input and clamps the demand multiplier', () => {
  const demand = demandFromRatio(0, 10);
  assert.throws(() => quote({ category: 'unknown', units: 1, demand }), /Unknown job category/);
  assert.throws(() => quote({ category: 'compute', units: 0, demand }), /positive integer/);
  assert.throws(() => quote({ category: 'compute', units: 1, replicas: 9, demand }), /replicas/);
  assert.throws(() => quote({ category: 'compute', units: 1, hardware: 'tpu', demand }), /hardware/);
  const clamped = quote({ category: 'compute', units: 1, demand: { level: 'peak', multiplier: 50, ratio: 1 } });
  assert.equal(clamped.demand.multiplier, MAX_MULTIPLIER);
  const clampedLow = quote({ category: 'compute', units: 1, demand: { level: 'low', multiplier: 0.01, ratio: 1 } });
  assert.equal(clampedLow.demand.multiplier, MIN_MULTIPLIER);
});
