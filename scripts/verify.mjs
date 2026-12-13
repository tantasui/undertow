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

import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeMetrics, formatAtomic, formatUsdc, isComplete, roundProfit } from './lib/metrics.mjs';
import { CLAIM_IDS, evaluate, loadRuns, makeLogReader, saleTxs } from './lib/claims.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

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
  const runs = loadRuns(ROOT, args.results);
  const results = evaluate(runs, makeLogReader(ROOT, args.logs), args.claims);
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
