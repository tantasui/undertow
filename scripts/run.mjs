#!/usr/bin/env node
// The sweep runner: for each shock, open a fresh max-LTV TSLAx position on the fork, gap the
// oracle down, let arbitrage move the pool to the new price, then liquidate round by round,
// selling each round's collateral into the same pool, until the liquidator stops.
//
//   surfpool start --network mainnet --no-tui --no-deploy -y     (in another terminal)
//   npm run sweep -- --size 100 [--shocks 16,18,20,25,30] [--max-rounds 60] [--no-save] [--rpc URL]
//   npm run sweep -- --size reserve        (collateral = all TSLAx deposited in the reserve on mainnet)
//
// Per shock, in one fork session:
//  1. Reset the Kamino reserves, Scope, the market and the Raydium pool to mainnet; catch the clock up.
//  2. If the USDC reserve cannot lend enough, a lender deposits USDC first (recorded).
//  3. Open the position (deposit, borrow to 99.8% of max, refresh).
//  4. Write the shocked price into Scope entries 338 and 273; refresh; record what the reserve read.
//  5. Pool alignment: an arbitrageur sells TSLAx into the Raydium pool until its price equals the
//     shocked oracle price, as arbitrage would at the open.
//  6. Rounds: the liquidator asks to repay the whole debt; Kamino caps the round (close factor,
//     bonus, collateral). It sells all collateral received. Stop when a round loses money
//     ("unprofitable"), the obligation is healthy, the debt is repaid or the collateral is gone.
//
// Every amount comes from a transaction's token balances or an account read. Writes
// results/tslax-<size>.json after every shock and every transaction log to logs/.

import { writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KaminoAction, PROGRAM_ID, VanillaObligation } from '@kamino-finance/klend-sdk';
import { KLEND, SCOPE, TSLAX, catchUpClock, getAccount, getClock, readReserve, readScopeEntry, resetAccount, resetReserve, setAccountData, writeScopeEntry } from './lib/fork.mjs';
import { TOKEN_2022, TOKEN_PROGRAM, USDC, fetchObligation, fundedSigner, ledger, loadMarket, makeSender, openPosition, refreshObligation, setTokenBalance, supplyUsdc } from './lib/kamino.mjs';
import { TSLAX_USDC_CLMM, loadRaydium, poolState, resetPool, sellInSteps } from './lib/raydium.mjs';
import { computeMetrics } from './lib/metrics.mjs';
import { makeRpc, tokenDelta } from './lib/tx.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = { rpc: 'http://127.0.0.1:8899', size: '100', shocks: [16, 18, 20, 25, 30], maxRounds: 60, fraction: 0.998, save: true };
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a === '--rpc') args.rpc = process.argv[++i];
  else if (a === '--size') args.size = process.argv[++i];
  else if (a === '--shocks') args.shocks = process.argv[++i].split(',').map(Number);
  else if (a === '--max-rounds') args.maxRounds = Number(process.argv[++i]);
  else if (a === '--fraction') args.fraction = Number(process.argv[++i]);
  else if (a === '--no-save') args.save = false;
  else throw new Error(`unknown argument ${a}`);
}
if (!(args.size === 'reserve' || Number(args.size) > 0)) throw new Error('--size must be a TSLAx amount or "reserve"');
if (!args.shocks.every((s) => s > 0 && s < 100)) throw new Error('--shocks must be percentages between 0 and 100');

const url = args.rpc;
const rpc = makeRpc(url);
const LIQUIDATOR_USDC = 100_000_000_000_000n; // 100M USDC: never the constraint
const bigintJson = (k, v) => (typeof v === 'bigint' ? v.toString() : v);
const logsSaved = new Set();

function saveLogs(sender) {
  if (!args.save) return;
  mkdirSync(join(ROOT, 'logs'), { recursive: true });
  for (const t of sender.sent) {
    if (logsSaved.has(t.sig)) continue;
    writeFileSync(join(ROOT, 'logs', `${t.sig}.log`), t.logs.join('\n') + '\n');
    logsSaved.add(t.sig);
  }
}

async function runShock(shockPct, shock, sender) {
  // 1. Mainnet state for everything this shock touches.
  for (const r of [TSLAX.reserve, USDC.reserve]) await resetReserve(url, r);
  for (const a of [TSLAX.scopePrices, TSLAX.market]) await resetAccount(url, a);
  const setupRay = await loadRaydium(url, TSLAX.market.toBase58());
  await resetPool(url, setupRay, TSLAX_USDC_CLMM);
  await catchUpClock(url, [TSLAX.reserve, USDC.reserve]);
  shock.forkSlot = Number((await getClock(url)).slot);
  const { market, tslax, usdc } = await loadMarket(url, rpc);

  const collateralAtomic = args.size === 'reserve' ? BigInt(tslax.getTotalSupply().floor().toFixed(0)) : BigInt(Math.round(Number(args.size) * 1e8));
  shock.collateralAtomic = collateralAtomic.toString();

  // 2. Enough USDC in the reserve for the borrow (value * LTV, plus 10%).
  const priceUsd = tslax.getOracleMarketPrice().toNumber();
  const needAtomic = BigInt(Math.ceil((Number(collateralAtomic) / 1e8) * priceUsd * (tslax.state.config.loanToValuePct / 100) * 1.1 * 1e6));
  const availableAtomic = BigInt(usdc.getLiquidityAvailableAmount().floor().toFixed(0));
  if (needAtomic > availableAtomic) {
    const amountAtomic = ((needAtomic - availableAtomic) / 1_000_000n + 1n) * 1_000_000n;
    const dep = await supplyUsdc({ url, rpc, market, usdc, sender, amountAtomic });
    shock.lenderDeposit = { usdcAtomic: dep.amountAtomic, availableBeforeAtomic: availableAtomic.toString(), tx: dep.tx };
  }

  // 3. The position.
  const before = sender.sent.length;
  const pos = await openPosition({ url, rpc, market, tslax, usdc, sender, collateralAtomic, fraction: args.fraction });
  shock.position = {
    obligation: pos.obligation,
    owner: pos.owner.address,
    maxLtvPct: pos.maxLtvPct,
    ltvPctAfterBorrow: pos.after.ltvPct,
    collateralAtomic: pos.collateralAtomic,
    debtUsdcAtomic: pos.after.debtUsdcAtomic,
    txs: sender.sent.slice(before).map((t) => t.sig),
  };

  // 4. The shock.
  const scope0 = await getAccount(url, TSLAX.scopePrices);
  const entry0 = readScopeEntry(scope0.data, TSLAX.priceEntry);
  const clock = await getClock(url);
  const value = (entry0.value * BigInt(Math.round((100 - shockPct) * 1000))) / 100000n;
  const stamp = { value, exp: entry0.exp, slot: clock.slot, unixTimestamp: BigInt(clock.unixTimestamp) };
  await setAccountData(url, TSLAX.scopePrices, scope0, writeScopeEntry(writeScopeEntry(scope0.data, TSLAX.priceEntry, stamp), TSLAX.twapEntry, stamp));
  const entry1 = readScopeEntry((await getAccount(url, TSLAX.scopePrices)).data, TSLAX.priceEntry);
  if (entry1.value !== value) throw new Error(`write did not stick: entry 338 reads ${entry1.value}, wrote ${value}`);
  const shockRefresh = await refreshObligation({ url, market, owner: pos.owner.address, payer: pos.owner, sender, label: 'refresh after shock' });
  const reserve1 = readReserve((await getAccount(url, TSLAX.reserve)).data);
  shock.oracle = {
    account: TSLAX.scopePrices.toBase58(),
    entries: { price: TSLAX.priceEntry, twap: TSLAX.twapEntry },
    priceBefore: entry0.usd,
    priceWritten: entry1.usd,
    priceReadByReserve: reserve1.marketPriceUsd,
    reserveFlagsAfterRefresh: reserve1.flags,
    refreshTx: shockRefresh.sig,
  };
  const start = await fetchObligation(rpc, pos.obligation);
  shock.start = { debtUsdcAtomic: start.debtUsdcAtomic, healthy: start.healthy, ltvPct: start.ltvPct, collateralValueUsd: start.depositedValueUsd };
  console.error(`[${shockPct}%] reserve reads $${reserve1.marketPriceUsd}; LTV ${start.ltvPct}%; healthy ${start.healthy}`);
  if (start.healthy) {
    shock.stopReason = 'not-liquidatable';
    return;
  }

  // 5. Pool alignment: arbitrage sells TSLAx until the pool's price equals the shocked oracle price.
  // The arbitrageur holds more TSLAx than any alignment needs (Raydium's SDK looks up its token
  // accounts while building the swap); the amount sold is computed below and read from the tx.
  const arb = await fundedSigner(rpc);
  await setTokenBalance(url, arb.address, TSLAX.mint.toBase58(), 100_000_000_000_000n, TOKEN_2022);
  const arbRay = await loadRaydium(url, arb.address);
  const now = async () => Number((await getClock(url)).unixTimestamp);
  const tslaxMint = TSLAX.mint.toBase58();
  const align = await sellInSteps({
    raydium: arbRay, poolId: TSLAX_USDC_CLMM, inputMint: tslaxMint, owner: arb.address, targetPrice: reserve1.marketPriceUsd,
    blockTimestamp: await now(), send: (ixs, label) => sender.send(arb, ixs, label), label: 'align pool',
  });
  shock.poolAlignment = {
    pool: TSLAX_USDC_CLMM,
    targetPriceUsd: reserve1.marketPriceUsd,
    priceBeforeUsd: align.priceBefore,
    priceAfterUsd: align.priceAfter,
    tslaxSoldAtomic: align.sent.reduce((a, t) => a - tokenDelta(t, arb.address, tslaxMint), 0n).toString(),
    usdcReceivedAtomic: align.sent.reduce((a, t) => a + tokenDelta(t, arb.address, USDC.mint), 0n).toString(),
    txs: align.sent.map((t) => t.sig),
    ...(align.exhaustedTx ? { poolExhaustedTx: align.exhaustedTx } : {}),
  };
  console.error(`[${shockPct}%] pool $${align.priceBefore} -> $${align.priceAfter} (target $${reserve1.marketPriceUsd}) in ${align.sent.length} swaps`);

  // 6. Liquidation rounds.
  const liquidator = await fundedSigner(rpc);
  await setTokenBalance(url, liquidator.address, USDC.mint, LIQUIDATOR_USDC, TOKEN_PROGRAM);
  const liqRay = await loadRaydium(url, liquidator.address);
  let current = start;
  for (let i = 1; i <= args.maxRounds; i++) {
    await market.reload();
    const obligation = await market.getObligationByWallet(pos.owner.address, new VanillaObligation(PROGRAM_ID));
    const liq = await KaminoAction.buildLiquidateTxns({
      kaminoMarket: market,
      amount: current.debtUsdcAtomic, // Kamino caps the round; the repaid amount is read from the transaction
      minCollateralReceiveAmount: '0',
      repayReserveAddress: usdc.address,
      withdrawReserveAddress: tslax.address,
      liquidator,
      obligationOwner: pos.owner.address,
      obligation,
      useV2Ixs: true,
      includeAtaIxs: true,
      initUserMetadata: { skipInitialization: true, skipLutCreation: true },
      currentLedgerInstant: await ledger(url),
    });
    const liqTx = await sender.sendAction(liquidator, liq, `liquidate ${i}`);
    const repaid = -tokenDelta(liqTx, liquidator.address, USDC.mint);
    const seized = tokenDelta(liqTx, liquidator.address, tslaxMint);
    if (seized <= 0n) throw new Error(`round ${i}: liquidation returned no TSLAx`);

    const sale = await sellInSteps({
      raydium: liqRay, poolId: TSLAX_USDC_CLMM, inputMint: tslaxMint, owner: liquidator.address, amountIn: seized,
      blockTimestamp: await now(), send: (ixs, label) => sender.send(liquidator, ixs, label), label: `sell ${i}`,
    });
    const usdcFromSale = sale.sent.reduce((a, t) => a + tokenDelta(t, liquidator.address, USDC.mint), 0n);

    await refreshObligation({ url, market, owner: pos.owner.address, payer: liquidator, sender, label: `refresh after round ${i}` });
    current = await fetchObligation(rpc, pos.obligation);
    const profit = usdcFromSale - repaid;
    shock.rounds.push({
      liquidateTx: liqTx.sig,
      ...(sale.sent.length === 1 ? { sellTx: sale.sent[0].sig } : { sellTxs: sale.sent.map((t) => t.sig) }),
      ...(sale.exhaustedTx ? { saleFailedTx: sale.exhaustedTx, collateralUnsoldAtomic: sale.unsoldAtomic.toString() } : {}),
      pool: TSLAX_USDC_CLMM,
      repaidUsdcAtomic: repaid.toString(),
      collateralSeizedAtomic: seized.toString(),
      usdcFromSaleAtomic: usdcFromSale.toString(),
      otherCostsUsdcAtomic: '0',
      debtAfterUsdcAtomic: current.debtUsdcAtomic,
      healthyAfter: current.healthy,
      ltvPctAfter: current.ltvPct,
      collateralValueUsdAfter: current.depositedValueUsd, // obligation's deposited value at the oracle price, after the refresh
      poolPriceBeforeUsd: sale.priceBefore,
      poolPriceAfterUsd: sale.priceAfter,
    });
    console.error(`[${shockPct}%] round ${i}: repaid ${repaid}, seized ${seized}, sold for ${usdcFromSale} (profit ${profit}) in ${sale.sent.length} swaps${sale.exhaustedTx ? `, pool ran out with ${sale.unsoldAtomic} unsold` : ''}; pool $${sale.priceAfter}; LTV ${current.ltvPct}% healthy ${current.healthy}`);

    if (profit < 0n) return void (shock.stopReason = 'unprofitable');
    if (BigInt(current.debtUsdcAtomic) === 0n) return void (shock.stopReason = 'repaid');
    if (BigInt(current.collateralCTokensAtomic) === 0n) return void (shock.stopReason = 'collateral-exhausted');
    if (current.healthy) return void (shock.stopReason = 'healthy');
  }
  shock.stopReason = 'round-limit';
}

async function main() {
  const label = args.size === 'reserve' ? 'reserve' : `${args.size}`;
  const file = join(ROOT, 'results', `tslax-${label}.json`);
  const run = {
    schema: 'undertow/run@1',
    asset: 'TSLAx',
    label: args.size === 'reserve' ? 'TSLAx, collateral = all TSLAx deposited in the reserve on mainnet' : `TSLAx, ${args.size} TSLAx collateral`,
    mint: TSLAX.mint.toBase58(),
    collateralDecimals: 8,
    market: TSLAX.market.toBase58(),
    reserve: TSLAX.reserve.toBase58(),
    forkSlot: null,
    programs: { klend: KLEND.toBase58(), scope: SCOPE.toBase58(), swap: null },
    method: {
      poolAlignment: 'before liquidating, an arbitrageur sells TSLAx into the pool until its price equals the shocked oracle price',
      borrowFraction: args.fraction,
      maxRounds: args.maxRounds,
    },
    shocks: [],
  };
  const swapProgram = (await poolState(await loadRaydium(url, TSLAX.market.toBase58()), TSLAX_USDC_CLMM)).programId;
  run.programs.swap = swapProgram;

  for (const shockPct of args.shocks) {
    const sender = makeSender(url, rpc);
    const shock = { shockPct, rounds: [] };
    run.shocks.push(shock);
    try {
      await runShock(shockPct, shock, sender);
    } catch (err) {
      console.error(`[${shockPct}%] error:`, err.message);
      shock.stopReason = 'error';
      shock.error = err.message;
    }
    run.forkSlot ??= shock.forkSlot;
    saveLogs(sender);
    const m = computeMetrics(run);
    run.reported = { t1ShockPct: m.t1ShockPct, t2ShockPct: m.t2ShockPct, strandedDebtUsdcAtomic: m.strandedDebtByShock };
    console.error(`[${shockPct}%] stop: ${shock.stopReason}; ${shock.rounds.length} rounds`);
    if (args.save) {
      mkdirSync(join(ROOT, 'results'), { recursive: true });
      writeFileSync(file, JSON.stringify(run, bigintJson, 2) + '\n');
    }
  }
  console.log(JSON.stringify({ file: args.save ? file : null, reported: run.reported, stops: run.shocks.map((s) => `${s.shockPct}%: ${s.stopReason} after ${s.rounds.length} rounds`) }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
