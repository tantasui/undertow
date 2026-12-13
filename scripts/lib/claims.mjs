// The claim checks behind npm run verify, shared with the report viewer (npm run viewer).
// Each check reads one recorded run (results/*.json) and its transaction logs (logs/<sig>.log)
// and returns {status, detail}. No writing here.

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { big, computeMetrics, formatUsdc, txSucceeded } from './metrics.mjs';

export const CLAIM_IDS = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
export const SCHEMA = 'undertow/run@1';
const LIQUIDATE_IX = /Instruction: LiquidateObligationAndRedeemReserveCollateral(V2)?$/;
const LTV_TOLERANCE_PP = 0.5; // claim (a)
const PRICE_TOLERANCE = 0.001; // claim (b): 0.1%

export function loadRuns(root, dir) {
  const abs = resolve(root, dir);
  if (!existsSync(abs)) return [];
  return readdirSync(abs)
    .filter((f) => f.endsWith('.json'))
    .map((f) => ({ file: join(dir, f), data: JSON.parse(readFileSync(join(abs, f), 'utf8')) }))
    .filter((r) => r.data.schema === SCHEMA);
}

export function makeLogReader(root, dir) {
  return (sig) => {
    // Signatures are base58; anything else (empty, a path) cannot name a log file.
    if (typeof sig !== 'string' || !/^[A-Za-z0-9_-]+$/.test(sig)) return null;
    const p = join(resolve(root, dir), `${sig}.log`);
    return existsSync(p) ? readFileSync(p, 'utf8').split('\n').map((l) => l.trimEnd()).filter(Boolean) : null;
  };
}

const NOT_RUN = (detail) => ({ status: 'not run', detail });
const FAIL = (detail) => ({ status: 'fail', detail });
const PASS = (detail) => ({ status: 'pass', detail });

// A round's sale is one transaction (sellTx) or, when it is too big for one, several (sellTxs).
export const saleTxs = (r) => r.sellTxs ?? (r.sellTx ? [r.sellTx] : []);
// A sale may end early because the pool ran out of liquidity: the failed transaction is then
// recorded (saleFailedTx) and its log must show the pool program failing with LiquidityInsufficient.
const exhaustionOk = (r, log, program) => {
  if (!r.saleFailedTx) return true;
  const lines = log(r.saleFailedTx) ?? [];
  return lines.some((l) => l.startsWith(`Program ${program} failed`)) && lines.some((l) => /LiquidityInsufficient/.test(l));
};
const saleOk = (r, log, program) =>
  (saleTxs(r).length > 0 || Boolean(r.saleFailedTx)) && saleTxs(r).every((sig) => txSucceeded(log(sig), program)) && exhaustionOk(r, log, program);

// One checker per claim. Each gets one run and returns {status, detail}.
const CHECKS = {
  // (a) The position can be created at max LTV.
  // The runner opens a fresh position for every shock (shocks[].position); a spike may record
  // one top-level position. Every recorded position is checked.
  a(run, log) {
    const positions = [
      ...(run.position ? [['position', run.position]] : []),
      ...(run.shocks ?? []).filter((s) => s.position).map((s) => [`shock ${s.shockPct}%`, s.position]),
    ];
    if (!positions.length) return NOT_RUN('no position recorded');
    const ltvs = [];
    for (const [tag, p] of positions) {
      const { maxLtvPct, ltvPctAfterBorrow, txs = [] } = p;
      if (typeof maxLtvPct !== 'number' || typeof ltvPctAfterBorrow !== 'number') return FAIL(`${tag}: maxLtvPct and ltvPctAfterBorrow must be numbers`);
      if (!txs.length) return FAIL(`${tag}: no deposit or borrow transactions recorded`);
      const badTx = txs.find((s) => !txSucceeded(log(s), run.programs?.klend));
      if (badTx) return FAIL(`${tag}: transaction ${badTx} has no successful Kamino log`);
      if (ltvPctAfterBorrow > maxLtvPct || ltvPctAfterBorrow < maxLtvPct - LTV_TOLERANCE_PP) {
        return FAIL(`${tag}: LTV after borrow ${ltvPctAfterBorrow}% is not within ${LTV_TOLERANCE_PP} pp below max ${maxLtvPct}%`);
      }
      ltvs.push(ltvPctAfterBorrow);
    }
    const maxLtv = positions[0][1].maxLtvPct;
    return PASS(
      positions.length === 1
        ? `LTV ${ltvs[0]}% vs max ${maxLtv}%; ${positions[0][1].txs.length} transactions succeeded`
        : `${positions.length} positions, LTV ${Math.min(...ltvs)}% to ${Math.max(...ltvs)}% vs max ${maxLtv}%; all transactions succeeded`,
    );
  },

  // (b) The oracle override changes the price the reserve reads.
  b(run, log) {
    const shocks = (run.shocks ?? []).filter((s) => s.oracle);
    if (!shocks.length) return NOT_RUN('no oracle override recorded');
    for (const s of shocks) {
      const { priceBefore, priceWritten, priceReadByReserve, refreshTx } = s.oracle;
      const tag = `shock ${s.shockPct}%`;
      if (![priceBefore, priceWritten, priceReadByReserve].every((n) => typeof n === 'number' && n > 0)) return FAIL(`${tag}: prices missing`);
      const expected = priceBefore * (1 - s.shockPct / 100);
      if (Math.abs(priceWritten - expected) / expected > PRICE_TOLERANCE) return FAIL(`${tag}: wrote ${priceWritten}, expected ${expected}`);
      if (Math.abs(priceReadByReserve - priceWritten) / priceWritten > PRICE_TOLERANCE) return FAIL(`${tag}: reserve read ${priceReadByReserve}, oracle holds ${priceWritten}`);
      if (!txSucceeded(log(refreshTx), run.programs?.klend)) return FAIL(`${tag}: refresh transaction has no successful Kamino log`);
    }
    return PASS(`reserve read the written price at ${shocks.length} shocks (within ${PRICE_TOLERANCE * 100}%)`);
  },

  // (c) One real liquidation executes.
  c(run, log) {
    const rounds = (run.shocks ?? []).flatMap((s) => s.rounds ?? []);
    if (!rounds.length) return NOT_RUN('no liquidation rounds recorded');
    const ok = rounds.filter((r) => {
      const lines = log(r.liquidateTx);
      return txSucceeded(lines, run.programs?.klend) && lines.some((l) => LIQUIDATE_IX.test(l));
    });
    if (!ok.length) return FAIL(`${rounds.length} rounds recorded, none has a successful liquidation log`);
    return PASS(`${ok.length} of ${rounds.length} liquidation transactions succeeded`);
  },

  // (d) Collateral can be sold through a real pool.
  d(run, log) {
    const rounds = (run.shocks ?? []).flatMap((s) => s.rounds ?? []);
    if (!rounds.length) return NOT_RUN('no sales recorded');
    const ok = rounds.filter(
      (r) => r.pool && saleOk(r, log, run.programs?.swap) && big(r.usdcFromSaleAtomic, 'usdcFromSaleAtomic') > 0n,
    );
    if (!ok.length) return FAIL(`${rounds.length} rounds recorded, none has a successful sale log`);
    const pools = [...new Set(ok.map((r) => r.pool))];
    return PASS(`${ok.length} sales succeeded through ${pools.length} pool(s): ${pools.join(', ')}`);
  },

  // (e) T1, (f) T2, (g) stranded debt: re-derived from the rounds; every round used needs both logs.
  e: (run, log) => checkMetric(run, log, 't1ShockPct', 'T1'),
  f: (run, log) => checkMetric(run, log, 't2ShockPct', 'T2'),
  g(run, log) {
    const pre = metricPreconditions(run, log);
    if (pre) return pre;
    const reported = run.reported.strandedDebtUsdcAtomic;
    if (!reported) return NOT_RUN('no stranded debt reported');
    const { strandedDebtByShock } = computeMetrics(run);
    for (const [shock, value] of Object.entries(strandedDebtByShock)) {
      if (reported[shock] !== value) return FAIL(`shock ${shock}%: reported ${reported[shock]}, recomputed ${value}`);
    }
    const extra = Object.keys(reported).filter((k) => !(k in strandedDebtByShock));
    if (extra.length) return FAIL(`stranded debt reported for untested shocks ${extra.join(', ')}`);
    return PASS(Object.entries(strandedDebtByShock).map(([k, v]) => `${k}%: ${formatUsdc(v)} USDC`).join('; '));
  },
};

function metricPreconditions(run, log) {
  if (!run.reported) return NOT_RUN('no reported metrics');
  const shocks = run.shocks ?? [];
  if (!shocks.length) return NOT_RUN('no shocks recorded');
  for (const s of shocks) {
    for (const [i, r] of (s.rounds ?? []).entries()) {
      if (!txSucceeded(log(r.liquidateTx), run.programs?.klend)) return FAIL(`shock ${s.shockPct}% round ${i + 1}: liquidation log missing or failed`);
      if (!saleOk(r, log, run.programs?.swap)) return FAIL(`shock ${s.shockPct}% round ${i + 1}: sale log missing or failed`);
    }
  }
  return null;
}

function checkMetric(run, log, key, name) {
  const pre = metricPreconditions(run, log);
  if (pre) return pre;
  if (!(key in run.reported)) return NOT_RUN(`${name} not reported`);
  const recomputed = computeMetrics(run)[key];
  const reported = run.reported[key];
  if (recomputed !== reported) return FAIL(`reported ${name} ${reported}, recomputed ${recomputed}`);
  const tested = (run.shocks ?? []).map((s) => s.shockPct).sort((a, b) => a - b);
  return PASS(recomputed === null ? `${name} not reached at tested shocks ${tested.join(', ')}%` : `${name} = ${recomputed}%`);
}

export function evaluate(runs, log, ids) {
  const out = {};
  for (const id of ids) {
    if (!runs.length) {
      out[id] = NOT_RUN('no results files in results/');
      continue;
    }
    const per = runs.map((r) => {
      try {
        return { file: r.file, ...CHECKS[id](r.data, log) };
      } catch (err) {
        return { file: r.file, status: 'fail', detail: err.message };
      }
    });
    const status = per.some((p) => p.status === 'fail') ? 'fail' : per.every((p) => p.status === 'pass') ? 'pass' : 'not run';
    out[id] = { status, detail: per.map((p) => `${p.file}: ${p.detail}`).join(' | ') };
  }
  return out;
}
