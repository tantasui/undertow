// Pure functions that turn a recorded run (results/*.json, schema undertow/run@1)
// into liquidator profit, T1, T2 and stranded debt. No I/O here, so tests can feed made-up runs.
// The format is described in docs/results-format.md.

export function big(value, field) {
  if (typeof value !== 'string' || !/^-?\d+$/.test(value)) {
    throw new Error(`${field} must be an integer string of atomic units, got ${JSON.stringify(value)}`);
  }
  return BigInt(value);
}

// Liquidator profit for one round: USDC received from the sale (already net of the pool's
// swap fee) minus USDC repaid, minus any other cost the runner recorded.
export function roundProfit(round, where) {
  return (
    big(round.usdcFromSaleAtomic, `${where}.usdcFromSaleAtomic`) -
    big(round.repaidUsdcAtomic, `${where}.repaidUsdcAtomic`) -
    big(round.otherCostsUsdcAtomic ?? '0', `${where}.otherCostsUsdcAtomic`)
  );
}

// Outcome of one shock. Rounds run in order; the "profitable prefix" is every round before the
// first one with profit < 0. Stranded debt is the debt left after that prefix, counted only if the
// obligation is still unhealthy: debt no liquidator can clear at a profit. It is not a loss on the
// lender's books (the collateral may still be worth more than the debt at the oracle price); it is
// debt the lender carries until the price recovers or liquidity returns. Debt left in an
// obligation that is healthy again is an ordinary loan and is not counted.
export function shockOutcome(shock, where) {
  if (!shock.start || typeof shock.start.healthy !== 'boolean') {
    throw new Error(`${where}.start.healthy must be true or false`);
  }
  let debt = big(shock.start.debtUsdcAtomic, `${where}.start.debtUsdcAtomic`);
  let healthy = shock.start.healthy;
  let inPrefix = true;
  const rounds = (shock.rounds ?? []).map((round, i) => {
    const at = `${where}.rounds[${i}]`;
    const profit = roundProfit(round, at);
    if (profit < 0n) inPrefix = false;
    if (inPrefix) {
      debt = big(round.debtAfterUsdcAtomic, `${at}.debtAfterUsdcAtomic`);
      if (typeof round.healthyAfter !== 'boolean') throw new Error(`${at}.healthyAfter must be true or false`);
      healthy = round.healthyAfter;
    }
    return { index: i + 1, profit, profitable: profit >= 0n };
  });
  const strandedDebt = healthy || debt <= 0n ? 0n : debt;
  return {
    shockPct: shock.shockPct,
    rounds,
    anyUnprofitable: rounds.some((r) => !r.profitable),
    debtAfterPrefix: debt,
    healthyAfterPrefix: healthy,
    strandedDebt,
  };
}

// Oracle-price value (USD) of the collateral left after the profitable prefix: the collateral
// that backs stranded debt. Undefined if the runner did not record it.
export function collateralValueAfterPrefix(shock, outcome) {
  const firstLoss = outcome.rounds.findIndex((r) => !r.profitable);
  const last = (firstLoss < 0 ? shock.rounds ?? [] : shock.rounds.slice(0, firstLoss)).at(-1);
  return last ? last.collateralValueUsdAfter : shock.start?.collateralValueUsd;
}

// A shock whose liquidation was cut short (a spike that runs one round, or a run that hit an
// error) says nothing about where liquidators stop or what debt is left, so it is not tested.
export const INCOMPLETE_STOP_REASONS = new Set(['round-limit', 'error']);
export const isComplete = (shock) => !INCOMPLETE_STOP_REASONS.has(shock.stopReason);

// T1: smallest shock where any round's profit is below zero.
// T2: smallest shock where stranded debt (as defined above) is above zero.
// null means "not reached at any tested shock". Only complete shocks count.
export function computeMetrics(run) {
  const shocks = (run.shocks ?? []).filter(isComplete).sort((a, b) => a.shockPct - b.shockPct);
  const outcomes = shocks.map((s) => shockOutcome(s, `shocks[shockPct=${s.shockPct}]`));
  const t1 = outcomes.find((o) => o.anyUnprofitable)?.shockPct ?? null;
  const t2 = outcomes.find((o) => o.strandedDebt > 0n)?.shockPct ?? null;
  const strandedDebtByShock = Object.fromEntries(outcomes.map((o) => [String(o.shockPct), o.strandedDebt.toString()]));
  return { outcomes, t1ShockPct: t1, t2ShockPct: t2, strandedDebtByShock };
}

export function formatAtomic(atomic, decimals) {
  const v = typeof atomic === 'bigint' ? atomic : BigInt(atomic);
  if (decimals == null) return v.toString();
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const base = 10n ** BigInt(decimals);
  const int = (abs / base).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const frac = (abs % base).toString().padStart(decimals, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${int}${frac ? '.' + frac : ''}`;
}

export const formatUsdc = (atomic) => formatAtomic(atomic, 6);

// A transaction log is the getTransaction meta.logMessages array, one message per line.
// It succeeded for a program if that program logged "success" and no program logged "failed".
export function txSucceeded(lines, programId) {
  if (!lines) return false;
  return lines.includes(`Program ${programId} success`) && !lines.some((l) => /^Program \S+ failed/.test(l));
}
