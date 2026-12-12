#!/usr/bin/env node
// Spike 1: overwrite the price the TSLAx reserve reads on a Surfpool fork and check that a
// reserve refresh picks it up.
//
//   surfpool start --network mainnet --no-tui --no-deploy -y     (in another terminal)
//   node scripts/spike/oracle-override.mjs --shock 20 [--no-twap] [--no-save] [--rpc URL]
//
// Writes the shocked price into Scope entry 338 (and the TWAP entry 273 unless --no-twap) with
// the fork's current slot and timestamp, sends refresh_reserve, and reads the reserve back.
// Saves each transaction's logs to logs/<sig>.log and the oracle section of results/tslax.json.

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Connection, Keypair, LAMPORTS_PER_SOL, Transaction } from '@solana/web3.js';
import { KLEND, SCOPE, TSLAX, getAccount, getClock, readReserve, readScopeEntry, refreshReserveIx, resetAccount, setAccountData, writeScopeEntry } from '../lib/fork.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const args = { rpc: 'http://127.0.0.1:8899', shock: 20, twap: true, save: true };
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a === '--rpc') args.rpc = process.argv[++i];
  else if (a === '--shock') args.shock = Number(process.argv[++i]);
  else if (a === '--no-twap') args.twap = false;
  else if (a === '--no-save') args.save = false;
  else throw new Error(`unknown argument ${a}`);
}
if (!(args.shock > 0 && args.shock < 100)) throw new Error('--shock must be between 0 and 100');

const conn = new Connection(args.rpc, 'confirmed');
const payer = Keypair.generate();

async function refresh(label) {
  const tx = new Transaction().add(refreshReserveIx({ reserve: TSLAX.reserve, market: TSLAX.market, scopePrices: TSLAX.scopePrices }));
  let sig;
  try {
    sig = await conn.sendTransaction(tx, [payer], { skipPreflight: true });
    await conn.confirmTransaction(sig, 'confirmed');
  } catch (err) {
    console.error(`${label}: send failed`, err.message);
    throw err;
  }
  const t = await conn.getTransaction(sig, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
  const logs = t?.meta?.logMessages ?? [];
  return { sig, err: t?.meta?.err ?? null, logs };
}

function saveLog(sig, logs) {
  mkdirSync(join(ROOT, 'logs'), { recursive: true });
  writeFileSync(join(ROOT, 'logs', `${sig}.log`), logs.join('\n') + '\n');
}

async function main() {
  const start = await getClock(args.rpc);
  await conn.confirmTransaction(await conn.requestAirdrop(payer.publicKey, LAMPORTS_PER_SOL), 'confirmed');

  // 1. Refresh with the oracle as copied from mainnet. Reset first, so an earlier run's
  //    overwrite on this fork does not become this run's starting price.
  await resetAccount(args.rpc, TSLAX.scopePrices);
  await resetAccount(args.rpc, TSLAX.reserve);
  const scope0 = await getAccount(args.rpc, TSLAX.scopePrices);
  if (scope0.owner !== SCOPE.toBase58()) throw new Error(`Scope account owner is ${scope0.owner}`);
  const entry0 = readScopeEntry(scope0.data, TSLAX.priceEntry);
  const twap0 = readScopeEntry(scope0.data, TSLAX.twapEntry);
  const base = await refresh('baseline refresh');
  const reserve0 = readReserve((await getAccount(args.rpc, TSLAX.reserve)).data);

  // 2. Overwrite entry 338 (and 273) with the shocked price, stamped with the fork's clock.
  const clock = await getClock(args.rpc);
  const value = (entry0.value * BigInt(Math.round((100 - args.shock) * 1000))) / 100000n;
  const stamp = { value, exp: entry0.exp, slot: clock.slot, unixTimestamp: BigInt(clock.unixTimestamp) };
  let data = writeScopeEntry(scope0.data, TSLAX.priceEntry, stamp);
  if (args.twap) data = writeScopeEntry(data, TSLAX.twapEntry, stamp);
  await setAccountData(args.rpc, TSLAX.scopePrices, scope0, data);
  const scope1 = await getAccount(args.rpc, TSLAX.scopePrices);
  const entry1 = readScopeEntry(scope1.data, TSLAX.priceEntry);
  const twap1 = readScopeEntry(scope1.data, TSLAX.twapEntry);
  if (entry1.value !== value) throw new Error(`write did not stick: entry 338 reads ${entry1.value}, wrote ${value}`);

  // 3. Refresh again and read what the reserve stored.
  const shocked = await refresh('shocked refresh');
  const reserve1 = readReserve((await getAccount(args.rpc, TSLAX.reserve)).data);

  const summary = {
    rpc: args.rpc,
    slotAtStart: start.slot.toString(),
    payer: payer.publicKey.toBase58(),
    shockPct: args.shock,
    twapWritten: args.twap,
    baseline: {
      scope338Usd: entry0.usd,
      scope338AgeSeconds: Number(clock.unixTimestamp - BigInt(entry0.unixTimestamp)),
      scope273Usd: twap0.usd,
      refreshTx: base.sig,
      refreshErr: base.err,
      reservePriceUsd: reserve0.marketPriceUsd,
      reserveFlags: reserve0.flags,
      priceOkForLiquidation: reserve0.priceOkForLiquidation,
    },
    shocked: {
      scope338Usd: entry1.usd,
      scope273Usd: twap1.usd,
      refreshTx: shocked.sig,
      refreshErr: shocked.err,
      reservePriceUsd: reserve1.marketPriceUsd,
      reserveFlags: reserve1.flags,
      missingFlags: ['PRICE_LOADED', 'PRICE_AGE_CHECKED', 'TWAP_CHECKED', 'TWAP_AGE_CHECKED', 'HEURISTIC_CHECKED', 'PRICE_USAGE_ALLOWED'].filter((f) => !reserve1.flags.includes(f)),
      priceOkForLiquidation: reserve1.priceOkForLiquidation,
    },
    shockedLogs: shocked.logs,
  };
  console.log(JSON.stringify(summary, (k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));

  if (!args.save) return;
  saveLog(base.sig, base.logs);
  saveLog(shocked.sig, shocked.logs);
  // Only the oracle section: no position or liquidation has run, so those stay absent ("not run").
  const file = join(ROOT, 'results', 'tslax.json');
  const run = existsSync(file)
    ? JSON.parse(readFileSync(file, 'utf8'))
    : { schema: 'undertow/run@1', asset: 'TSLAx', mint: TSLAX.mint.toBase58(), collateralDecimals: 8, market: TSLAX.market.toBase58(), reserve: TSLAX.reserve.toBase58(), forkSlot: Number(start.slot), programs: { klend: KLEND.toBase58(), scope: SCOPE.toBase58() }, shocks: [] };
  const oracle = {
    account: TSLAX.scopePrices.toBase58(),
    entries: { price: TSLAX.priceEntry, twap: args.twap ? TSLAX.twapEntry : null },
    priceBefore: entry0.usd,
    priceWritten: entry1.usd,
    priceReadByReserve: reserve1.marketPriceUsd,
    reserveFlagsAfterRefresh: reserve1.flags,
    refreshTx: shocked.sig,
  };
  const existing = run.shocks.find((s) => s.shockPct === args.shock);
  if (existing) existing.oracle = oracle;
  else run.shocks.push({ shockPct: args.shock, oracle });
  run.shocks.sort((a, b) => a.shockPct - b.shockPct);
  mkdirSync(join(ROOT, 'results'), { recursive: true });
  writeFileSync(file, JSON.stringify(run, null, 2) + '\n');
  console.error(`saved logs/${shocked.sig}.log and results/tslax.json`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
