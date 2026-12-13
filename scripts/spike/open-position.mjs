#!/usr/bin/env node
// Spike 2: open a TSLAx position at Kamino's max LTV on a Surfpool fork.
//
//   surfpool start --network mainnet --no-tui --no-deploy -y     (in another terminal)
//   node scripts/spike/open-position.mjs [--collateral 100] [--fraction 0.998] [--no-save] [--rpc URL]
//
// Funds a fresh wallet with TSLAx (Token-2022) using surfnet_setTokenAccount, deposits it into the
// xStocks Market, then borrows USDC up to --fraction of the SDK's max borrow amount. LTV is read
// from the obligation account on chain after the borrow. Saves every transaction's logs to logs/
// and the position section of results/tslax.json.

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { address, generateKeyPairSigner, lamports } from '@solana/kit';
import { DEFAULT_RECENT_SLOT_DURATION_MS, KaminoAction, KaminoMarket, Obligation, PROGRAM_ID, VanillaObligation } from '@kamino-finance/klend-sdk';
import { KLEND, SCOPE, TSLAX, getClock, resetAccount, resetReserve, restampScope, rpc as rawRpc } from '../lib/fork.mjs';
import { makeRpc, sendIxs } from '../lib/tx.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const USDC = {
  reserve: '97zoywd8mPZsGTg8q1wdD2Wgkdrs2tqusp1Qqcxbyj7E',
  mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  priceEntry: 13,
  twapEntry: 456,
};
const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const SF = 2n ** 60n;

const args = { rpc: 'http://127.0.0.1:8899', collateral: 100, fraction: 0.998, save: true };
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a === '--rpc') args.rpc = process.argv[++i];
  else if (a === '--collateral') args.collateral = Number(process.argv[++i]);
  else if (a === '--fraction') args.fraction = Number(process.argv[++i]);
  else if (a === '--no-save') args.save = false;
  else throw new Error(`unknown argument ${a}`);
}

const rpc = makeRpc(args.rpc);
const scopeEntries = [TSLAX.priceEntry, TSLAX.twapEntry, USDC.priceEntry, USDC.twapEntry];
const sent = [];

async function ledger() {
  const c = await getClock(args.rpc);
  return { slot: c.slot, blockTime: BigInt(c.unixTimestamp) };
}

async function send(owner, ixs, label) {
  if (!ixs.length) return null;
  await restampScope(args.rpc, TSLAX.scopePrices, scopeEntries);
  const r = await sendIxs(rpc, owner, ixs, label);
  sent.push(r);
  const errText = r.err ? JSON.stringify(r.err, (k, v) => (typeof v === 'bigint' ? v.toString() : v)) : '';
  const tail = r.err ? r.logs.slice(-12) : r.logs.filter((l) => /failed/.test(l)).slice(-3);
  console.error(`${label}: ${r.sig} ${r.err ? 'FAILED ' + errText : 'ok'}${tail.length ? '\n  ' + tail.join('\n  ') : ''}`);
  if (r.err) throw new Error(`${label} failed`);
  return r;
}

// The SDK splits an action into setup and lending instructions. Account creation goes in a first
// transaction; refresh_reserve / refresh_obligation must run in the same slot as the action, so any
// refresh the SDK put in setup moves into the second transaction.
async function sendAction(owner, action, label) {
  console.error(`${label} instructions: ${KaminoAction.actionToIxLabels(action).join(', ')}`);
  const isRefresh = (i) => /^refresh/i.test(action.setupIxsLabels[i] ?? '');
  const create = action.setupIxs.filter((_, i) => !isRefresh(i));
  const refreshes = action.setupIxs.filter((_, i) => isRefresh(i));
  await send(owner, create.length ? [...action.computeBudgetIxs, ...create] : [], `${label} setup`);
  return send(owner, [...action.computeBudgetIxs, ...refreshes, ...action.inBetweenIxs, ...action.lendingIxs, ...action.cleanupIxs], label);
}

function readLtv(data) {
  const o = Obligation.decode(Buffer.from(data)).toJSON();
  const deposited = BigInt(o.depositedValueSf);
  const debt = BigInt(o.borrowFactorAdjustedDebtValueSf);
  const borrow = o.borrows.find((b) => b.borrowReserve === USDC.reserve);
  return {
    ltvPct: deposited === 0n ? 0 : Number((debt * 10n ** 9n) / deposited) / 1e7,
    depositedValueUsd: Number(deposited) / Number(SF),
    debtValueUsd: Number(debt) / Number(SF),
    debtUsdcAtomic: borrow ? (BigInt(borrow.borrowedAmountSf) / SF).toString() : '0',
  };
}

async function main() {
  // Mainnet state for everything this run touches.
  for (const r of [TSLAX.reserve, USDC.reserve]) await resetReserve(args.rpc, r);
  for (const a of [TSLAX.scopePrices, TSLAX.market]) await resetAccount(args.rpc, a);
  const startClock = await getClock(args.rpc);

  const owner = await generateKeyPairSigner();
  await rpc.requestAirdrop(owner.address, lamports(2_000_000_000n)).send();
  const collateralAtomic = BigInt(Math.round(args.collateral * 1e8));
  await rawRpc(args.rpc, 'surfnet_setTokenAccount', [owner.address, TSLAX.mint.toBase58(), { amount: Number(collateralAtomic) }, TOKEN_2022]);

  await restampScope(args.rpc, TSLAX.scopePrices, scopeEntries);
  const market = await KaminoMarket.load(rpc, TSLAX.market.toBase58(), DEFAULT_RECENT_SLOT_DURATION_MS);
  const tslaxReserve = market.getReserveByAddress(address(TSLAX.reserve.toBase58()));
  const usdcReserve = market.getReserveByAddress(address(USDC.reserve));
  if (tslaxReserve.state.config.tokenInfo.scopeConfiguration.priceFeed !== usdcReserve.state.config.tokenInfo.scopeConfiguration.priceFeed) {
    throw new Error('TSLAx and USDC reserves read different Scope accounts; restamp both');
  }
  const maxLtvPct = tslaxReserve.state.config.loanToValuePct;

  // Deposit.
  const deposit = await KaminoAction.buildDepositTxns({
    kaminoMarket: market,
    amount: collateralAtomic.toString(),
    reserveAddress: tslaxReserve.address,
    owner,
    obligation: new VanillaObligation(PROGRAM_ID),
    useV2Ixs: true,
    scopeRefreshConfig: undefined,
    includeAtaIxs: true,
    requestElevationGroup: false,
    initUserMetadata: { skipInitialization: false, skipLutCreation: true },
    currentLedgerInstant: await ledger(),
  });
  await sendAction(owner, deposit, 'deposit');

  // Borrow USDC up to the max the SDK computes, times --fraction.
  await restampScope(args.rpc, TSLAX.scopePrices, scopeEntries);
  await market.reload();
  const obligation = await market.getObligationByWallet(owner.address, new VanillaObligation(PROGRAM_ID));
  if (!obligation) throw new Error('obligation not found after deposit');
  const maxBorrow = obligation.getMaxBorrowAmountV2(market, usdcReserve.address, await ledger());
  const borrowAtomic = BigInt(maxBorrow.mul(args.fraction).floor().toFixed(0));
  console.error(`max borrow ${maxBorrow.toFixed(0)} atomic USDC; borrowing ${borrowAtomic}`);
  const borrow = await KaminoAction.buildBorrowTxns({
    kaminoMarket: market,
    amount: borrowAtomic.toString(),
    reserveAddress: usdcReserve.address,
    owner,
    obligation,
    useV2Ixs: true,
    scopeRefreshConfig: undefined,
    includeAtaIxs: true,
    requestElevationGroup: false,
    initUserMetadata: { skipInitialization: true, skipLutCreation: true },
    currentLedgerInstant: await ledger(),
  });
  await sendAction(owner, borrow, 'borrow');

  // The obligation stores its debt value only when refresh_obligation runs, and the borrow's refresh
  // ran before the borrow. One more refresh-only transaction makes the program recompute the LTV.
  await restampScope(args.rpc, TSLAX.scopePrices, scopeEntries);
  await market.reload();
  const borrowed = await market.getObligationByWallet(owner.address, new VanillaObligation(PROGRAM_ID));
  const refresh = await KaminoAction.buildRefreshObligationTxns({
    kaminoMarket: market,
    payer: owner,
    obligation: borrowed,
    currentLedgerInstant: await ledger(),
  });
  await sendAction(owner, refresh, 'refresh');

  // LTV from the obligation account as the program left it after that refresh.
  const acct = await rpc.getAccountInfo(obligation.obligationAddress, { encoding: 'base64' }).send();
  const after = readLtv(Buffer.from(acct.value.data[0], 'base64'));
  const summary = {
    slotAtStart: startClock.slot.toString(),
    owner: owner.address,
    obligation: obligation.obligationAddress,
    collateralTslax: args.collateral,
    tslaxPriceUsd: tslaxReserve.getOracleMarketPrice().toNumber(),
    maxLtvPct,
    borrowedUsdcAtomic: borrowAtomic.toString(),
    ...after,
    txs: sent.map((t) => ({ label: t.label, sig: t.sig })),
  };
  console.log(JSON.stringify(summary, null, 2));

  if (!args.save) return;
  mkdirSync(join(ROOT, 'logs'), { recursive: true });
  for (const t of sent) writeFileSync(join(ROOT, 'logs', `${t.sig}.log`), t.logs.join('\n') + '\n');
  const file = join(ROOT, 'results', 'tslax.json');
  const run = existsSync(file)
    ? JSON.parse(readFileSync(file, 'utf8'))
    : { schema: 'undertow/run@1', asset: 'TSLAx', mint: TSLAX.mint.toBase58(), collateralDecimals: 8, market: TSLAX.market.toBase58(), reserve: TSLAX.reserve.toBase58(), forkSlot: Number(startClock.slot), programs: { klend: KLEND.toBase58(), scope: SCOPE.toBase58() }, shocks: [] };
  run.position = {
    obligation: obligation.obligationAddress,
    owner: owner.address,
    forkSlot: Number(startClock.slot),
    maxLtvPct,
    ltvPctAfterBorrow: after.ltvPct,
    collateralAtomic: collateralAtomic.toString(),
    debtUsdcAtomic: after.debtUsdcAtomic,
    txs: sent.map((t) => t.sig),
  };
  mkdirSync(join(ROOT, 'results'), { recursive: true });
  writeFileSync(file, JSON.stringify(run, null, 2) + '\n');
  console.error(`saved ${sent.length} logs and results/tslax.json`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
