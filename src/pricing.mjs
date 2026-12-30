// Dynamic pricing engine. All amounts in micro-credits (see ledger.mjs).

export const REWARD_POOL_SHARE = 0.85; // share of each settled unit charge paid to verified workers
export const NETWORK_SHARE = 1 - REWARD_POOL_SHARE; // share of each settled unit charge kept by the network
export const REWARD_POOL_BPS = 8500; // basis points used for exact integer pool calculation
export const PROVIDER_SHARE = REWARD_POOL_SHARE; // kept as an alias for existing imports
export const VERIFICATION_FACTOR_STEP = 0.9; // extra requester cost for each extra replica

export const CATEGORY_BASE = {
  compute: { unit: 'task', micro: 2_000_000, replicas: 2, hardware: 'cpu', verifiable: 'exact' },
  hash: { unit: 'task', micro: 1_000_000, replicas: 2, hardware: 'cpu', verifiable: 'exact' },
  embedding: { unit: '1k_tokens', micro: 300_000, replicas: 2, hardware: 'cpu', verifiable: 'exact' },
  inference: { unit: '1k_tokens', micro: 1_500_000, replicas: 1, hardware: 'cpu', verifiable: 'single' },
};

export const HARDWARE_FACTOR = { cpu: 1.0, gpu: 2.0, high_mem: 1.25 };
export const PRIORITY_FACTOR = { normal: 1.0, high: 1.5 };

// Demand bands. Ratio = pending work / available worker capacity.
export const DEMAND_BANDS = [
  { level: 'low', maxRatio: 0.25, multiplier: 0.75 },
  { level: 'normal', maxRatio: 0.6, multiplier: 1.0 },
  { level: 'high', maxRatio: 1.2, multiplier: 1.5 },
  { level: 'peak', maxRatio: Infinity, multiplier: 2.0 },
];

export const MAX_MULTIPLIER = 2.0;
export const MIN_MULTIPLIER = 0.75;

export function demandFromRatio(pendingUnits, capacityUnits) {
  const ratio = pendingUnits / Math.max(1, capacityUnits);
  const band = DEMAND_BANDS.find((b) => ratio < b.maxRatio) || DEMAND_BANDS[DEMAND_BANDS.length - 1];
  return {
    level: band.level,
    multiplier: band.multiplier,
    ratio: Number(ratio.toFixed(3)),
    pendingUnits,
    capacityUnits,
  };
}

export function verificationFactor(replicas) {
  return 1 + VERIFICATION_FACTOR_STEP * (replicas - 1);
}

// Split one settled unit charge into the 85% worker reward pool and 15% network allocation.
// Integer micro-credits are used throughout; any fractional micro-credit goes to the network side.
export function allocationForUnit(costPerUnit) {
  if (!Number.isSafeInteger(costPerUnit) || costPerUnit <= 0) throw new Error('costPerUnit must be a positive integer');
  const rewardPool = Math.floor((costPerUnit * REWARD_POOL_BPS) / 10_000);
  return { rewardPool, networkAllocation: costPerUnit - rewardPool };
}

// Split the reward pool equally among all verified replicas. The first `remainder`
// replicas (in task order) receive one extra micro-credit so the shares sum exactly to the pool.
export function rewardShares(rewardPool, verifiedCount) {
  if (!Number.isSafeInteger(rewardPool) || rewardPool < 0) throw new Error('rewardPool must be a non-negative integer');
  if (!Number.isInteger(verifiedCount) || verifiedCount < 1) throw new Error('verifiedCount must be a positive integer');
  const base = Math.floor(rewardPool / verifiedCount);
  const remainder = rewardPool - base * verifiedCount;
  return Array.from({ length: verifiedCount }, (_, i) => base + (i < remainder ? 1 : 0));
}

// Quote one job. `demand` is the object returned by demandFromRatio.
export function quote({ category, units = 1, replicas, hardware, priority = 'normal', complexity = 1, demand }) {
  const base = CATEGORY_BASE[category];
  if (!base) throw new Error(`Unknown job category: ${category}`);
  if (!Number.isInteger(units) || units < 1) throw new Error('units must be a positive integer');
  if (!demand || typeof demand.multiplier !== 'number') throw new Error('demand multiplier is required');

  const reps = replicas ?? base.replicas;
  if (!Number.isInteger(reps) || reps < 1 || reps > 5) throw new Error('replicas must be 1..5');
  const hw = hardware ?? base.hardware;
  if (!(hw in HARDWARE_FACTOR)) throw new Error(`Unknown hardware class: ${hw}`);
  const prio = PRIORITY_FACTOR[priority];
  if (!prio) throw new Error(`Unknown priority: ${priority}`);
  if (!(complexity > 0)) throw new Error('complexity must be > 0');

  const clampedMultiplier = Math.min(MAX_MULTIPLIER, Math.max(MIN_MULTIPLIER, demand.multiplier));
  const unitPrice = Math.round(base.micro * clampedMultiplier * HARDWARE_FACTOR[hw] * prio * complexity);
  const costPerUnit = Math.round(unitPrice * verificationFactor(reps));
  const { rewardPool, networkAllocation } = allocationForUnit(costPerUnit);
  const rewardPerReplica = Math.floor(rewardPool / reps); // expected base share when all quoted replicas verify
  const feePerUnit = networkAllocation;
  const total = costPerUnit * units;

  return {
    category,
    units,
    replicas: reps,
    hardware: hw,
    priority,
    complexity,
    unitPrice,
    costPerUnit,
    rewardPoolPerUnit: rewardPool,
    networkAllocationPerUnit: networkAllocation,
    rewardPerReplica,
    feePerUnit,
    total,
    providerShare: REWARD_POOL_SHARE,
    verificationFactor: verificationFactor(reps),
    demand: { level: demand.level, multiplier: clampedMultiplier, ratio: demand.ratio },
    verifiable: base.verifiable,
  };
}
