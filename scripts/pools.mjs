#!/usr/bin/env node
// npm run pools [-- --refresh]
//
// Two questions a reader of the results should be able to check:
//
//   1. Is the pool the runs sell into actually the pool a liquidator would use?
//      The runs sell TSLAx through one Raydium CLMM pool. This lists every TSLAx pool Coingecko
//      knows, deepest first, so that choice is evidence rather than an assertion.
//   2. How big is a weekend gap in practice?
//      The sweep tests 16% to 30%. This measures Friday-close to Monday-close on the pool's own
//      history, so the shock list can be read against moves that actually happened.
//
// Writes results/pools.json. Reruns read the committed cache in data/coingecko/ and need no key;
// --refresh goes to the network, which needs COINGECKO_API_KEY in .env.

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { poolOhlcv, tokenPools, weekendMoves } from './lib/coingecko.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const args = { refresh: false };
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === '--refresh') args.refresh = true;
  else throw new Error(`unknown argument ${process.argv[i]}`);
}

// The asset and the pool the runs actually used, read from the recorded results so this script
// can never drift from them.
const run = JSON.parse(readFileSync(join(ROOT, 'results', 'tslax-100.json'), 'utf8'));
const mint = run.mint;
const usedPool = run.shocks[0].rounds[0].pool;

const usd = (n) => `$${n.toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
const pct = (n) => `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`;

const pools = await tokenPools(mint, { refresh: args.refresh });
const candles = await poolOhlcv(usedPool, { refresh: args.refresh });
const moves = weekendMoves(candles);

// Only the quote currency the loan is denominated in can repay USDC debt. A TSLAx/SOL or
// TSLAx/memecoin pool is not an exit for a liquidator holding USDC debt, so it is counted
// separately from the USDC-paired depth.
const usdcPools = pools.filter((p) => /\bUSDC\b/.test(p.name));
const usdcLiquidity = usdcPools.reduce((a, p) => a + p.liquidityUsd, 0);
const used = pools.find((p) => p.address === usedPool);
const rank = pools.findIndex((p) => p.address === usedPool) + 1;

console.log(`TSLAx (${mint})`);
console.log(`${pools.length} pools; ${usdcPools.length} quoted in USDC holding ${usd(usdcLiquidity)}\n`);
console.log('Deepest pools:');
for (const p of pools.slice(0, 8)) {
  const mark = p.address === usedPool ? ' <- used by the runs' : '';
  console.log(`  ${p.name.padEnd(18)} ${p.dex.padEnd(14)} ${usd(p.liquidityUsd).padStart(12)}${mark}`);
}

if (!used) {
  console.log(`\nWARNING: ${usedPool}, the pool the runs sold through, is not in Coingecko's list.`);
} else {
  const share = (used.liquidityUsd / usdcLiquidity) * 100;
  console.log(
    `\nThe runs sold through ${used.name} on ${used.dex}: rank ${rank} of ${pools.length} by depth, ` +
      `${share.toFixed(1)}% of all USDC-paired TSLAx liquidity.`,
  );
}

const drops = moves.filter((m) => m.movePct < 0);
const worst = moves.reduce((a, m) => (m.movePct < a.movePct ? m : a), moves[0]);
console.log(`\nWeekend moves, ${candles.length} days of pool history (${moves.length} weekends):`);
console.log(`  ${drops.length} fell, worst ${pct(worst.movePct)} (Fri ${worst.friday} to Mon ${worst.monday})`);
for (const t of [10, 16, 20, 30]) {
  console.log(`  weekends down ${t}% or more: ${moves.filter((m) => m.movePct <= -t).length}`);
}
console.log('\nThe sweep tests gaps of 16% and up, so it tests gaps larger than any weekend in this');
console.log('history. The thresholds are a stress test, not a forecast. Data by Coingecko API.');

const out = {
  schema: 'undertow/pools@1',
  asset: run.asset,
  mint,
  generatedAt: new Date().toISOString(),
  source: 'Coingecko API',
  poolUsedByRuns: usedPool,
  poolUsedRankByLiquidity: rank || null,
  usdcPairedLiquidityUsd: usdcLiquidity,
  pools,
  weekend: {
    poolHistoryDays: candles.length,
    weekends: moves.length,
    fell: drops.length,
    worstMovePct: worst?.movePct ?? null,
    worstWeekend: worst ? { friday: worst.friday, monday: worst.monday } : null,
    moves,
  },
};
writeFileSync(join(ROOT, 'results', 'pools.json'), `${JSON.stringify(out, null, 2)}\n`);
console.log('\nwrote results/pools.json');
