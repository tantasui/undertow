#!/usr/bin/env node
// Spike 3: one real Kamino liquidation and one real sale, in one fork session.
//
//   surfpool start --network mainnet --no-tui --no-deploy -y     (in another terminal)
//   node scripts/spike/liquidate-once.mjs [--shock 16] [--collateral 100] [--fraction 0.998] [--no-save] [--rpc URL]
//
// 1. Reset the Kamino reserves, Scope and the Raydium pool to mainnet; catch the fork clock up.
// 2. Open a max-LTV TSLAx position (as in Spike 2).
// 3. Write a --shock % lower TSLAx price into Scope entries 338 and 273; refresh; read it back.
// 4. A fresh liquidator with USDC repays up to the close factor of the debt
//    (liquidate_obligation_and_redeem_reserve_collateral_v2) and receives TSLAx.
// 5. It sells that TSLAx into the deepest public TSLAx/USDC pool (Raydium CLMM).
// 6. Refresh and record the obligation after the round. Stops after one round (stopReason
//    "round-limit"), so this run counts for claims (c) and (d) but not for T1, T2 or stranded debt.
//
// Amounts come from each transaction's pre/post token balances. Saves every log to logs/ and
// writes a fresh results/tslax.json: everything in it comes from this one fork session.

import { writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KaminoAction, PROGRAM_ID, VanillaObligation } from '@kamino-finance/klend-sdk';
import { KLEND, SCOPE, TSLAX, catchUpClock, getAccount, getClock, readReserve, readScopeEntry, resetAccount, resetReserve, setAccountData, writeScopeEntry } from '../lib/fork.mjs';
import { TOKEN_PROGRAM, USDC, fetchObligation, fundedSigner, ledger, loadMarket, makeSender, openPosition, refreshObligation, setTokenBalance } from '../lib/kamino.mjs';
import { TSLAX_USDC_CLMM, loadRaydium, resetPool, sellInSteps } from '../lib/raydium.mjs';
import { makeRpc, tokenDelta } from '../lib/tx.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const args = { rpc: 'http://127.0.0.1:8899', shock: 16, collateral: 100, fraction: 0.998, save: true };
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a === '--rpc') args.rpc = process.argv[++i];
  else if (a === '--shock') args.shock = Number(process.argv[++i]);
  else if (a === '--collateral') args.collateral = Number(process.argv[++i]);
  else if (a === '--fraction') args.fraction = Number(process.argv[++i]);
  else if (a === '--no-save') args.save = false;
  else throw new Error(`unknown argument ${a}`);
}
if (!(args.shock > 0 && args.shock < 100)) throw new Error('--shock must be between 0 and 100');

const ALL_FLAGS = ['PRICE_LOADED', 'PRICE_AGE_CHECKED', 'TWAP_CHECKED', 'TWAP_AGE_CHECKED', 'HEURISTIC_CHECKED', 'PRICE_USAGE_ALLOWED'];
const LIQUIDATOR_USDC = 1_000_000_000_000n; // 1,000,000 USDC

async function main() {
  const url = args.rpc;
  const rpc = makeRpc(url);
  const sender = makeSender(url, rpc);

  // 1. Mainnet state for everything this run touches.
  for (const r of [TSLAX.reserve, USDC.reserve]) await resetReserve(url, r);
  for (const a of [TSLAX.scopePrices, TSLAX.market]) await resetAccount(url, a);
  const liquidator = await fundedSigner(rpc);
  const raydium = await loadRaydium(url, liquidator.address);
  await resetPool(url, raydium, TSLAX_USDC_CLMM);
  await catchUpClock(url, [TSLAX.reserve, USDC.reserve]);
  const startClock = await getClock(url);

  // 2. The position.
  const { market, tslax, usdc } = await loadMarket(url, rpc);
  const pos = await openPosition({ url, rpc, market, tslax, usdc, sender, collateral: args.collateral, fraction: args.fraction });
  const positionTxs = sender.sent.map((t) => t.sig);

  // 3. The shock: write the lower price into the price and TWAP entries, stamped with the fork's clock.
  const scope0 = await getAccount(url, TSLAX.scopePrices);
  const entry0 = readScopeEntry(scope0.data, TSLAX.priceEntry);
  const clock = await getClock(url);
  const value = (entry0.value * BigInt(Math.round((100 - args.shock) * 1000))) / 100000n;
  const stamp = { value, exp: entry0.exp, slot: clock.slot, unixTimestamp: BigInt(clock.unixTimestamp) };
  await setAccountData(url, TSLAX.scopePrices, scope0, writeScopeEntry(writeScopeEntry(scope0.data, TSLAX.priceEntry, stamp), TSLAX.twapEntry, stamp));
  const entry1 = readScopeEntry((await getAccount(url, TSLAX.scopePrices)).data, TSLAX.priceEntry);
  if (entry1.value !== value) throw new Error(`write did not stick: entry 338 reads ${entry1.value}, wrote ${value}`);
  const shockRefresh = await refreshObligation({ url, market, owner: pos.owner.address, payer: pos.owner, sender, label: 'refresh after shock' });
  const reserve1 = readReserve((await getAccount(url, TSLAX.reserve)).data);
  const start = await fetchObligation(rpc, pos.obligation);
  console.error(`after a ${args.shock}% shock: reserve reads $${reserve1.marketPriceUsd}, LTV ${start.ltvPct}%, healthy ${start.healthy}`);

  const shock = {
    shockPct: args.shock,
    oracle: {
      account: TSLAX.scopePrices.toBase58(),
      entries: { price: TSLAX.priceEntry, twap: TSLAX.twapEntry },
      priceBefore: entry0.usd,
      priceWritten: entry1.usd,
      priceReadByReserve: reserve1.marketPriceUsd,
      reserveFlagsAfterRefresh: reserve1.flags,
      refreshTx: shockRefresh.sig,
    },
    start: { debtUsdcAtomic: start.debtUsdcAtomic, healthy: start.healthy, ltvPct: start.ltvPct },
    rounds: [],
    stopReason: start.healthy ? 'not-liquidatable' : 'round-limit',
  };

  if (!start.healthy) {
    // 4. One liquidation round, repaying the close factor's share of the debt.
    await setTokenBalance(url, liquidator.address, USDC.mint, LIQUIDATOR_USDC, TOKEN_PROGRAM);
    const closeFactorPct = market.state.liquidationMaxDebtCloseFactorPct;
    const repay = (BigInt(start.debtUsdcAtomic) * BigInt(closeFactorPct)) / 100n;
    await market.reload();
    const obligation = await market.getObligationByWallet(pos.owner.address, new VanillaObligation(PROGRAM_ID));
    const liq = await KaminoAction.buildLiquidateTxns({
      kaminoMarket: market,
      amount: repay.toString(),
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
    const liqTx = await sender.sendAction(liquidator, liq, 'liquidate');
    const repaid = -tokenDelta(liqTx, liquidator.address, USDC.mint);
    const seized = tokenDelta(liqTx, liquidator.address, TSLAX.mint.toBase58());
    console.error(`repaid ${repaid} atomic USDC (close factor ${closeFactorPct}%), received ${seized} atomic TSLAx`);
    if (seized <= 0n) throw new Error('liquidation returned no TSLAx (collateral tokens instead?)');

    // 5. Sell everything seized into the pool.
    const sale = await sellInSteps({
      raydium, poolId: TSLAX_USDC_CLMM, inputMint: TSLAX.mint.toBase58(), owner: liquidator.address, amountIn: seized,
      blockTimestamp: Number((await getClock(url)).unixTimestamp), send: (ixs, label) => sender.send(liquidator, ixs, label), label: 'sell',
    });
    if (sale.sent.length !== 1) throw new Error(`the sale took ${sale.sent.length} transactions; this spike records one`);
    const sellTx = sale.sent[0];
    const usdcFromSale = tokenDelta(sellTx, liquidator.address, USDC.mint);
    const soldTslax = -tokenDelta(sellTx, liquidator.address, TSLAX.mint.toBase58());
    console.error(`sold ${soldTslax} atomic TSLAx for ${usdcFromSale} atomic USDC; pool $${sale.priceBefore} -> $${sale.priceAfter}`);

    // 6. The obligation after the round.
    await refreshObligation({ url, market, owner: pos.owner.address, payer: liquidator, sender, label: 'refresh after round' });
    const end = await fetchObligation(rpc, pos.obligation);
    shock.rounds.push({
      liquidateTx: liqTx.sig,
      sellTx: sellTx.sig,
      pool: TSLAX_USDC_CLMM,
      repaidUsdcAtomic: repaid.toString(),
      collateralSeizedAtomic: seized.toString(),
      usdcFromSaleAtomic: usdcFromSale.toString(),
      otherCostsUsdcAtomic: '0',
      debtAfterUsdcAtomic: end.debtUsdcAtomic,
      healthyAfter: end.healthy,
      ltvPctAfter: end.ltvPct,
      poolPriceBeforeUsd: sale.priceBefore,
      poolPriceAfterUsd: sale.priceAfter,
    });
    shock.swapProgram = sale.programId;
  }

  const run = {
    schema: 'undertow/run@1',
    asset: 'TSLAx',
    mint: TSLAX.mint.toBase58(),
    collateralDecimals: 8,
    market: TSLAX.market.toBase58(),
    reserve: TSLAX.reserve.toBase58(),
    forkSlot: Number(startClock.slot),
    programs: { klend: KLEND.toBase58(), scope: SCOPE.toBase58(), ...(shock.swapProgram ? { swap: shock.swapProgram } : {}) },
    position: {
      obligation: pos.obligation,
      owner: pos.owner.address,
      forkSlot: Number(startClock.slot),
      maxLtvPct: pos.maxLtvPct,
      ltvPctAfterBorrow: pos.after.ltvPct,
      collateralAtomic: pos.collateralAtomic,
      debtUsdcAtomic: pos.after.debtUsdcAtomic,
      txs: positionTxs,
    },
    shocks: [shock],
  };
  delete shock.swapProgram;
  console.log(JSON.stringify({ ...run, liquidator: liquidator.address, txs: sender.sent.map((t) => `${t.label}: ${t.sig}`) }, null, 2));

  if (!args.save) return;
  mkdirSync(join(ROOT, 'logs'), { recursive: true });
  for (const t of sender.sent) writeFileSync(join(ROOT, 'logs', `${t.sig}.log`), t.logs.join('\n') + '\n');
  mkdirSync(join(ROOT, 'results'), { recursive: true });
  writeFileSync(join(ROOT, 'results', 'tslax.json'), JSON.stringify(run, null, 2) + '\n');
  console.error(`saved ${sender.sent.length} logs and results/tslax.json`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
