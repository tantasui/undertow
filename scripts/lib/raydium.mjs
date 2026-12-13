// Selling seized collateral into a Raydium CLMM pool on the fork. The pool is read from the fork
// (not Raydium's API), so each sale sees the state the previous sale left.

import { Connection, PublicKey } from '@solana/web3.js';
import { PoolUtils, Raydium, TxVersion, getPdaExBitmapAccount } from '@raydium-io/raydium-sdk-v2';
import BN from 'bn.js';
import Decimal from 'decimal.js';
import { resetAccount } from './fork.mjs';
import { computeUnitLimitIx, fromWeb3Ix, tokenDelta } from './tx.mjs';

// Deepest public TSLAx/USDC pool found on 2026-12-13 (Jupiter routed 64-90% of no-RFQ quotes
// through it); see docs/spikes/spike-3-liquidation.md.
export const TSLAX_USDC_CLMM = '8aDaBQkTrS6HVMjyc6EZebgdiaXhLYGriDWKWWp1NpFF';

export async function loadRaydium(url, owner) {
  const connection = new Connection(url, 'confirmed');
  const raydium = await Raydium.load({
    connection,
    owner: new PublicKey(owner),
    cluster: 'mainnet',
    disableLoadToken: true,
    disableFeatureCheck: true,
    blockhashCommitment: 'confirmed',
  });
  return raydium;
}

export async function poolState(raydium, poolId) {
  const r = await raydium.clmm.getPoolInfoFromRpc(poolId);
  return { ...r, price: r.poolInfo.price, programId: r.poolInfo.programId };
}

// Refetch the pool, its vaults, observation, bitmap extension and the tick arrays the SDK loads,
// so a rerun starts from mainnet's pool and not from an earlier run's sales.
export async function resetPool(url, raydium, poolId) {
  const r = await raydium.clmm.getPoolInfoFromRpc(poolId);
  const programId = new PublicKey(r.poolInfo.programId);
  const accounts = [
    poolId,
    r.poolKeys.vault.A,
    r.poolKeys.vault.B,
    r.computePoolInfo.observationId.toBase58(),
    getPdaExBitmapAccount(programId, new PublicKey(poolId)).publicKey.toBase58(),
    ...r.tickArrays.map((t) => t.address.toBase58()),
  ];
  for (const a of accounts) await resetAccount(url, new PublicKey(a));
  return accounts;
}

const swapIxs = async ({ raydium, r, inputMint, amountIn, amountOutMin, remainingAccounts, priceLimit }) => {
  const { builder } = await raydium.clmm.swap({
    poolInfo: r.poolInfo,
    poolKeys: r.poolKeys,
    inputMint,
    amountIn: new BN(amountIn.toString()),
    amountOutMin,
    priceLimit,
    observationId: r.computePoolInfo.observationId,
    ownerInfo: { useSOLBalance: false },
    remainingAccounts,
    txVersion: TxVersion.LEGACY,
  });
  return [computeUnitLimitIx(), ...builder.allInstructions.map(fromWeb3Ix)];
};

// Sell token A (`inputMint`) into the pool in steps that each move the price by at most
// `stepPct`: one transaction that crosses too many ticks runs out of compute. Two uses:
//  - amountIn: sell exactly this much (a liquidator selling seized collateral);
//  - targetPrice: sell until the pool's price (token B per token A, e.g. USDC per TSLAx) falls to
//    this price (arbitrage after the oracle gaps down).
// If the pool runs out of liquidity (LiquidityInsufficient), it stops and returns the failed
// transaction as exhaustedTx and, for an amountIn sale, what is left unsold.
// Each step's amount comes from the SDK's quote with a price limit, and the swap carries the same
// limit. `send(ixs, label)` sends one step; amounts sold and received are read from each
// transaction's token balances by the caller.
export async function sellInSteps({ raydium, poolId, inputMint, owner, amountIn = null, targetPrice = null, stepPct = 5, slippage = 0.005, blockTimestamp, send, label }) {
  if ((amountIn == null) === (targetPrice == null)) throw new Error('give exactly one of amountIn and targetPrice');
  let remaining = amountIn == null ? null : BigInt(amountIn);
  const sent = [];
  let priceBefore = null;
  let exhausted = null;
  for (let step = 1; step <= 200; step++) {
    const r = await raydium.clmm.getPoolInfoFromRpc(poolId);
    const { poolInfo, computePoolInfo, tickData } = r;
    if (poolInfo.mintA.address !== inputMint) throw new Error('sellInSteps expects the input to be token A');
    priceBefore ??= poolInfo.price;
    if (remaining != null && remaining <= 0n) break;
    if (targetPrice != null && poolInfo.price <= targetPrice) break;
    const limit = Math.max(targetPrice ?? 0, poolInfo.price * (1 - stepPct / 100));
    const priceLimit = new Decimal(limit);
    const q = PoolUtils.computeAmountOut({
      poolInfo: computePoolInfo,
      tickarrayBitmapExtension: computePoolInfo.exBitmapInfo,
      tickArrayCache: tickData[poolId],
      baseMint: new PublicKey(inputMint),
      epochInfo: await raydium.fetchEpochInfo(),
      amountIn: new BN((remaining ?? 1_000_000_000_000_000n).toString()),
      slippage,
      priceLimit,
      catchLiquidityInsufficient: true,
      blockTimestamp,
    });
    const chunk = BigInt(q.realAmountIn.amount.toString());
    if (chunk <= 0n) break;
    const ixs = await swapIxs({ raydium, r, inputMint, amountIn: chunk, amountOutMin: q.minAmountOut.amount, remainingAccounts: q.remainingAccounts, priceLimit });
    let res;
    try {
      res = await send(ixs, `${label} ${step}`);
    } catch (err) {
      // The pool has no liquidity left in this direction: stop and report what is unsold.
      if (err.result?.logs?.some((l) => /LiquidityInsufficient/.test(l))) {
        exhausted = err.result.sig;
        break;
      }
      throw err;
    }
    sent.push(res);
    const sold = -tokenDelta(res, owner, inputMint);
    if (sold <= 0n) throw new Error(`${label} ${step}: sold nothing`);
    if (remaining != null) remaining -= sold;
  }
  if (!exhausted && remaining != null && remaining > 0n) throw new Error(`${label}: ${remaining} left unsold after 200 steps`);
  const end = (await raydium.clmm.getPoolInfoFromRpc(poolId)).poolInfo;
  return { sent, priceBefore, priceAfter: end.price, programId: end.programId, exhaustedTx: exhausted, unsoldAtomic: remaining ?? 0n };
}
