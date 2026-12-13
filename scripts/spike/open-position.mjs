#!/usr/bin/env node
// Spike 2: open a TSLAx position at Kamino's max LTV on a Surfpool fork.
//
//   surfpool start --network mainnet --no-tui --no-deploy -y     (in another terminal)
//   node scripts/spike/open-position.mjs [--collateral 100] [--fraction 0.998] [--no-save] [--rpc URL]
//
// Funds a fresh wallet with TSLAx (Token-2022) using surfnet_setTokenAccount, deposits it into the
// xStocks Market, then borrows USDC up to --fraction of the SDK's max borrow amount. LTV is read
// from the obligation account after a refresh. Saves every transaction's logs to logs/ and the
// position section of results/tslax.json.

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KLEND, SCOPE, TSLAX, catchUpClock, getClock, resetAccount, resetReserve } from '../lib/fork.mjs';
import { USDC, loadMarket, makeSender, openPosition } from '../lib/kamino.mjs';
import { makeRpc } from '../lib/tx.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const args = { rpc: 'http://127.0.0.1:8899', collateral: 100, fraction: 0.998, save: true };
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a === '--rpc') args.rpc = process.argv[++i];
  else if (a === '--collateral') args.collateral = Number(process.argv[++i]);
  else if (a === '--fraction') args.fraction = Number(process.argv[++i]);
  else if (a === '--no-save') args.save = false;
  else throw new Error(`unknown argument ${a}`);
}

async function main() {
  const url = args.rpc;
  const rpc = makeRpc(url);
  // Mainnet state for everything this run touches.
  for (const r of [TSLAX.reserve, USDC.reserve]) await resetReserve(url, r);
  for (const a of [TSLAX.scopePrices, TSLAX.market]) await resetAccount(url, a);
  await catchUpClock(url, [TSLAX.reserve, USDC.reserve]);
  const startClock = await getClock(url);

  const sender = makeSender(url, rpc);
  const { market, tslax, usdc } = await loadMarket(url, rpc);
  const pos = await openPosition({ url, rpc, market, tslax, usdc, sender, collateral: args.collateral, fraction: args.fraction });
  const summary = {
    slotAtStart: startClock.slot.toString(),
    owner: pos.owner.address,
    obligation: pos.obligation,
    collateralTslax: args.collateral,
    tslaxPriceUsd: tslax.getOracleMarketPrice().toNumber(),
    maxLtvPct: pos.maxLtvPct,
    borrowedUsdcAtomic: pos.borrowedUsdcAtomic,
    ...pos.after,
    txs: sender.sent.map((t) => ({ label: t.label, sig: t.sig })),
  };
  console.log(JSON.stringify(summary, null, 2));

  if (!args.save) return;
  mkdirSync(join(ROOT, 'logs'), { recursive: true });
  for (const t of sender.sent) writeFileSync(join(ROOT, 'logs', `${t.sig}.log`), t.logs.join('\n') + '\n');
  const file = join(ROOT, 'results', 'tslax.json');
  const run = existsSync(file)
    ? JSON.parse(readFileSync(file, 'utf8'))
    : { schema: 'undertow/run@1', asset: 'TSLAx', mint: TSLAX.mint.toBase58(), collateralDecimals: 8, market: TSLAX.market.toBase58(), reserve: TSLAX.reserve.toBase58(), forkSlot: Number(startClock.slot), programs: { klend: KLEND.toBase58(), scope: SCOPE.toBase58() }, shocks: [] };
  run.position = {
    obligation: pos.obligation,
    owner: pos.owner.address,
    forkSlot: Number(startClock.slot),
    maxLtvPct: pos.maxLtvPct,
    ltvPctAfterBorrow: pos.after.ltvPct,
    collateralAtomic: pos.collateralAtomic,
    debtUsdcAtomic: pos.after.debtUsdcAtomic,
    txs: sender.sent.map((t) => t.sig),
  };
  mkdirSync(join(ROOT, 'results'), { recursive: true });
  writeFileSync(file, JSON.stringify(run, null, 2) + '\n');
  console.error(`saved ${sender.sent.length} logs and results/tslax.json`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
