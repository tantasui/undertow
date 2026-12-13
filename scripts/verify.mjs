#!/usr/bin/env node
// npm run verify [-- --claim a,c] [--check] [--results results] [--logs logs]
//
// Checks every claim in docs/CLAIMS.md against the recorded runs (results/*.json) and their
// transaction logs (logs/<signature>.log), offline and without a key. It does not re-execute
// transactions: it re-derives every number from the recorded rounds and checks every
// transaction the numbers rest on has a successful log. Re-execution from fixtures is
// `npm run replay` (Spike 4), which does not exist yet.
//
// Then it rewrites the status column of docs/CLAIMS.md and the gallery tables in README.md.
// Exit code: 1 if any claim fails, else 0. --check writes nothing.

import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { big, computeMetrics, formatAtomic, formatUsdc, isComplete, roundProfit, txSucceeded } from './lib/metrics.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLAIM_IDS = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
const SCHEMA = 'undertow/run@1';
const LIQUIDATE_IX = /Instruction: LiquidateObligationAndRedeemReserveCollateral(V2)?$/;
const LTV_TOLERANCE_PP = 0.5; // claim (a)
const PRICE_TOLERANCE = 0.001; // claim (b): 0.1%

function parseArgs(argv) {
  const args = { results: 'results', logs: 'logs', check: false, claims: CLAIM_IDS };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--check') args.check = true;
    else if (a === '--results') args.results = argv[++i];
    else if (a === '--logs') args.logs = argv[++i];
    else if (a === '--claim') args.claims = argv[++i].split(',').map((s) => s.trim().toLowerCase());
    else throw new Error(`unknown argument ${a}`);
  }
  const bad = args.claims.filter((c) => !CLAIM_IDS.includes(c));
  if (bad.length) throw new Error(`unknown claim ${bad.join(', ')}; claims are ${CLAIM_IDS.join(', ')}`);
  return args;
}

function loadRuns(dir) {
  const abs = resolve(ROOT, dir);
  if (!existsSync(abs)) return [];
  return readdirSync(abs)
    .filter((f) => f.endsWith('.json'))
    .map((f) => ({ file: join(dir, f), data: JSON.parse(readFileSync(join(abs, f), 'utf8')) }))
    .filter((r) => r.data.schema === SCHEMA);
}

function makeLogReader(dir) {
  return (sig) => {
    // Signatures are base58; anything else (empty, a path) cannot name a log file.
    if (typeof sig !== 'string' || !/^[A-Za-z0-9_-]+$/.test(sig)) return null;
    const p = join(resolve(ROOT, dir), `${sig}.log`);
    return existsSync(p) ? readFileSync(p, 'utf8').split('\n').map((l) => l.trimEnd()).filter(Boolean) : null;
  };
}

const NOT_RUN = (detail) => ({ status: 'not run', detail });
const FAIL = (detail) => ({ status: 'fail', detail });
const PASS = (detail) => ({ status: 'pass', detail });

// A round's sale is one transaction (sellTx) or, when it is too big for one, several (sellTxs).
const saleTxs = (r) => r.sellTxs ?? (r.sellTx ? [r.sellTx] : []);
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

function evaluate(runs, log, ids) {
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

// docs/CLAIMS.md: replace the last cell of each row whose first cell starts with "(x)",
// and the block between the verify markers.
function writeClaims(results) {
  const path = join(ROOT, 'docs/CLAIMS.md');
  let md = readFileSync(path, 'utf8');
  md = md
    .split('\n')
    .map((line) => {
      const m = line.match(/^\|\s*\(([a-z])\)/);
      if (!m || !results[m[1]]) return line;
      const cells = line.split('|');
      cells[cells.length - 2] = ` ${results[m[1]].status} `;
      return cells.join('|');
    })
    .join('\n');
  // Keep the detail lines of claims not checked this time (verify --claim a).
  const old = new Map([...readBlock(md, 'verify').matchAll(/^- \(([a-z])\) .*$/gm)].map((m) => [m[1], m[0]]));
  for (const [id, r] of Object.entries(results)) old.set(id, `- (${id}) **${r.status}**: ${r.detail}`);
  md = replaceBlock(md, 'verify', CLAIM_IDS.filter((id) => old.has(id)).map((id) => old.get(id)).join('\n'));
  writeFileSync(path, md);
  // The claims table itself, for the README.
  return md.split('\n').filter((l) => /^\|\s*(Claim\s*\||---|\([a-z]\))/.test(l)).join('\n');
}

function readBlock(text, name) {
  const i = text.indexOf(`<!-- ${name}:start -->`);
  const j = text.indexOf(`<!-- ${name}:end -->`);
  return i < 0 || j < i ? '' : text.slice(i, j);
}

function replaceBlock(text, name, body) {
  const start = `<!-- ${name}:start -->`;
  const end = `<!-- ${name}:end -->`;
  const i = text.indexOf(start);
  const j = text.indexOf(end);
  if (i < 0 || j < i) throw new Error(`markers ${start} ... ${end} not found`);
  return text.slice(0, i + start.length) + '\n' + body + '\n' + text.slice(j);
}

// README.md: the sweep summary and the attack gallery, one row per liquidation attempt.
function galleryMarkdown(runs) {
  if (!runs.length) return '_Not run. No results files in `results/` yet._';
  const parts = [];
  const ALL_FLAGS = ['PRICE_LOADED', 'PRICE_AGE_CHECKED', 'TWAP_CHECKED', 'TWAP_AGE_CHECKED', 'HEURISTIC_CHECKED', 'PRICE_USAGE_ALLOWED'];
  for (const { file, data: run } of runs) {
    const dec = run.collateralDecimals;
    const shocks = [...(run.shocks ?? [])].sort((a, b) => a.shockPct - b.shockPct);
    parts.push(`**${run.label ?? run.asset}** (\`${file}\`, fork slot ${run.forkSlot ?? 'not recorded'})`);

    const overrides = shocks.filter((s) => s.oracle);
    if (overrides.length) {
      parts.push('', 'Oracle overrides:', '', '| Shock | Price before (USD) | Price written (USD) | Price the reserve read (USD) | Price checks that failed | Evidence |', '| --- | --- | --- | --- | --- | --- |');
      for (const s of overrides) {
        const o = s.oracle;
        const failed = o.reserveFlagsAfterRefresh ? ALL_FLAGS.filter((f) => !o.reserveFlagsAfterRefresh.includes(f)).join(', ') || 'none' : 'not recorded';
        parts.push(`| ${s.shockPct}% | ${o.priceBefore} | ${o.priceWritten} | ${o.priceReadByReserve} | ${failed} | [refresh](logs/${o.refreshTx}.log) |`);
      }
    }

    const aligned = shocks.filter((s) => s.poolAlignment);
    if (aligned.length) {
      parts.push('', 'Pool moved to the shocked price by arbitrage before liquidating:', '', '| Shock | Pool price before (USD) | Pool price after (USD) | Target (oracle, USD) | TSLAx sold by arbitrage | Evidence |', '| --- | --- | --- | --- | --- | --- |');
      for (const s of aligned) {
        const a = s.poolAlignment;
        const links = (a.txs ?? []).map((sig, j, all) => `[swap${all.length > 1 ? ' ' + (j + 1) : ''}](logs/${sig}.log)`).join(' · ') || 'none needed';
        parts.push(`| ${s.shockPct}% | ${a.priceBeforeUsd.toFixed(4)} | ${a.priceAfterUsd.toFixed(4)} | ${a.targetPriceUsd} | ${formatAtomic(a.tslaxSoldAtomic ?? '0', dec)} | ${links} |`);
      }
    }
    const topped = shocks.filter((s) => s.lenderDeposit);
    if (topped.length) {
      parts.push('', `A lender deposited USDC into the USDC reserve first, because it could not lend enough for this position: ${topped.map((s) => `${s.shockPct}%: ${formatUsdc(s.lenderDeposit.usdcAtomic)} USDC ([tx](logs/${s.lenderDeposit.tx}.log))`).join('; ')}.`);
    }
    const failed = shocks.filter((s) => s.stopReason === 'error');
    if (failed.length) parts.push('', `Runs that failed: ${failed.map((s) => `${s.shockPct}% (${s.error ?? 'no message'})`).join('; ')}.`);

    // Liquidation tables only for shocks where a liquidation was set up (they have a start state).
    const liquidated = shocks.filter((s) => s.start);
    if (!liquidated.length) {
      parts.push('', '_Liquidation: not run._', '');
      continue;
    }
    const m = computeMetrics({ ...run, shocks: liquidated });
    const cut = liquidated.filter((s) => !isComplete(s));
    if (cut.length) {
      parts.push('', `Stopped early, so not part of T1, T2 or stranded debt: ${cut.map((s) => `${s.shockPct}% (${s.stopReason})`).join(', ')}.`);
    }
    if (!m.outcomes.length) {
      parts.push('', 'T1, T2 and stranded debt: not run (no shock was liquidated to the end).');
    } else {
      parts.push('', `T1 = ${m.t1ShockPct ?? 'not reached'}${m.t1ShockPct != null ? '%' : ''}, T2 = ${m.t2ShockPct ?? 'not reached'}${m.t2ShockPct != null ? '%' : ''}`);
      parts.push('', 'Stranded debt is debt no liquidator can clear at a profit through the pool. The collateral still backing it is shown at the oracle price: it is not a loss on the books, it is debt the lender carries until the price recovers or liquidity returns.');
      parts.push('', '| Shock | Rounds | Stopped because | Debt left after profitable rounds (USDC) | Obligation still unhealthy | Stranded debt (USDC) | Collateral behind it, at the oracle price (USD) |', '| --- | --- | --- | --- | --- | --- | --- |');
      const byShock = new Map(liquidated.map((s) => [s.shockPct, s]));
      for (const o of m.outcomes) {
        const s = byShock.get(o.shockPct);
        const prefix = o.rounds.findIndex((r) => !r.profitable);
        const last = (prefix < 0 ? s.rounds : s.rounds.slice(0, prefix)).at(-1);
        const value = last ? last.collateralValueUsdAfter : s.start.collateralValueUsd;
        const valueText = o.strandedDebt > 0n ? (typeof value === 'number' ? value.toLocaleString('en-US', { maximumFractionDigits: 2 }) : 'not recorded') : '';
        parts.push(`| ${o.shockPct}% | ${o.rounds.length} | ${s.stopReason ?? 'not recorded'} | ${formatUsdc(o.debtAfterPrefix)} | ${o.healthyAfterPrefix ? 'no' : 'yes'} | ${formatUsdc(o.strandedDebt)} | ${valueText} |`);
      }
    }
    parts.push('', '| Shock | Round | Repaid (USDC) | Collateral seized | Sold for (USDC) | Liquidator profit (USDC) | Result | Evidence |', '| --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const s of liquidated) {
      if (!(s.rounds ?? []).length) {
        parts.push(`| ${s.shockPct}% | none | | | | | no liquidation attempted: ${s.stopReason ?? 'reason not recorded'} | |`);
        continue;
      }
      s.rounds.forEach((r, i) => {
        const p = roundProfit(r, 'round');
        const unsold = BigInt(r.collateralUnsoldAtomic ?? '0');
        const short = unsold > 0n ? `; the pool ran out of liquidity with ${formatAtomic(unsold, dec)} unsold ([failed swap](logs/${r.saleFailedTx}.log))` : '';
        const result = (p >= 0n ? 'profitable' : 'unprofitable: the sale returned less than the repayment plus costs') + short;
        parts.push(`| ${s.shockPct}% | ${i + 1} | ${formatUsdc(r.repaidUsdcAtomic)} | ${formatAtomic(r.collateralSeizedAtomic, dec)} | ${formatUsdc(r.usdcFromSaleAtomic)} | ${formatUsdc(p)} | ${result} | [liquidation](logs/${r.liquidateTx}.log) · ${saleTxs(r).map((sig, j, all) => `[sale${all.length > 1 ? ' ' + (j + 1) : ''}](logs/${sig}.log)`).join(' · ')} |`);
      });
    }
    parts.push('');
  }
  return parts.join('\n').trimEnd();
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const runs = loadRuns(args.results);
  const results = evaluate(runs, makeLogReader(args.logs), args.claims);
  for (const [id, r] of Object.entries(results)) console.log(`(${id}) ${r.status.padEnd(7)} ${r.detail}`);
  if (!args.check) {
    const table = writeClaims(results);
    const readme = join(ROOT, 'README.md');
    let text = readFileSync(readme, 'utf8');
    text = replaceBlock(text, 'claims', table);
    text = replaceBlock(text, 'gallery', galleryMarkdown(runs));
    writeFileSync(readme, text);
    console.log('updated docs/CLAIMS.md and README.md');
  }
  process.exit(Object.values(results).some((r) => r.status === 'fail') ? 1 : 0);
}

main();
