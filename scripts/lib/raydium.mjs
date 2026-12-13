// Selling seized collateral into a Raydium CLMM pool on the fork. The pool is read from the fork
// (not Raydium's API), so each sale sees the state the previous sale left.

import { Connection, PublicKey } from '@solana/web3.js';
import { PoolUtils, Raydium, TxVersion, getPdaExBitmapAccount } from '@raydium-io/raydium-sdk-v2';
import BN from 'bn.js';
import { resetAccount } from './fork.mjs';
import { fromWeb3Ix } from './tx.mjs';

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

// Instructions that sell `amountIn` of `inputMint` into the pool, with the SDK's quote.
// amountOutMin is the quote less `slippage`, so a sale that does worse than quoted fails.
export async function buildSell({ raydium, poolId, inputMint, amountIn, slippage = 0.005, blockTimestamp }) {
  const r = await raydium.clmm.getPoolInfoFromRpc(poolId);
  const { poolInfo, poolKeys, computePoolInfo, tickData } = r;
  const tokenOut = poolInfo.mintA.address === inputMint ? poolInfo.mintB : poolInfo.mintA;
  const quote = PoolUtils.computeAmountOutFormat({
    poolInfo: computePoolInfo,
    tickarrayBitmapExtension: computePoolInfo.exBitmapInfo,
    tickArrayCache: tickData[poolId],
    amountIn: new BN(amountIn.toString()),
    tokenOut,
    slippage,
    epochInfo: await raydium.fetchEpochInfo(),
    blockTimestamp,
  });
  const { builder } = await raydium.clmm.swap({
    poolInfo,
    poolKeys,
    inputMint,
    amountIn: new BN(amountIn.toString()),
    amountOutMin: quote.minAmountOut.amount.raw,
    observationId: computePoolInfo.observationId,
    ownerInfo: { useSOLBalance: false },
    remainingAccounts: quote.remainingAccounts,
    txVersion: TxVersion.LEGACY,
  });
  return {
    ixs: builder.allInstructions.map(fromWeb3Ix),
    programId: poolInfo.programId,
    priceBefore: poolInfo.price,
    expectedOutAtomic: quote.amountOut.amount.raw.toString(),
    minOutAtomic: quote.minAmountOut.amount.raw.toString(),
    priceImpactPct: Number(quote.priceImpact.toFixed(6)),
  };
}
