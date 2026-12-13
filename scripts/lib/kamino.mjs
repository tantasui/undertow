// Kamino steps on a Surfpool fork, shared by the spikes and the runner: send SDK actions, open a
// max-LTV TSLAx position, refresh an obligation and read it back. Found in Spike 2; see
// docs/spikes/spike-2-position.md for why each step is there.

import { address, generateKeyPairSigner, lamports } from '@solana/kit';
import { DEFAULT_RECENT_SLOT_DURATION_MS, KaminoAction, KaminoMarket, Obligation, PROGRAM_ID, VanillaObligation } from '@kamino-finance/klend-sdk';
import { TSLAX, getClock, restampScope, rpc as rawRpc } from './fork.mjs';
import { sendIxs } from './tx.mjs';

export const USDC = {
  reserve: '97zoywd8mPZsGTg8q1wdD2Wgkdrs2tqusp1Qqcxbyj7E',
  mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  priceEntry: 13,
  twapEntry: 456,
};
export const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
export const SCOPE_ENTRIES = [TSLAX.priceEntry, TSLAX.twapEntry, USDC.priceEntry, USDC.twapEntry];
const SF = 2n ** 60n;
const bigintJson = (k, v) => (typeof v === 'bigint' ? v.toString() : v);

export async function ledger(url) {
  const c = await getClock(url);
  return { slot: c.slot, blockTime: BigInt(c.unixTimestamp) };
}

// Sends transactions on the fork and keeps every result (signature, error, logs, token balances)
// in `sent`, in order. Scope prices are restamped before each send so they never go stale.
export function makeSender(url, rpc) {
  const sent = [];
  async function send(signer, ixs, label) {
    if (!ixs.length) return null;
    await restampScope(url, TSLAX.scopePrices, SCOPE_ENTRIES);
    const r = await sendIxs(rpc, signer, ixs, label);
    sent.push(r);
    const tail = r.err ? r.logs.slice(-12) : [];
    console.error(`${label}: ${r.sig} ${r.err ? 'FAILED ' + JSON.stringify(r.err, bigintJson) : 'ok'}${tail.length ? '\n  ' + tail.join('\n  ') : ''}`);
    if (r.err) throw Object.assign(new Error(`${label} failed`), { result: r });
    return r;
  }
  // Account creation goes first; refresh_reserve / refresh_obligation must share a transaction
  // (a slot) with the action, so refreshes the SDK put in setup move into the action's transaction.
  async function sendAction(signer, action, label) {
    console.error(`${label} instructions: ${KaminoAction.actionToIxLabels(action).join(', ')}`);
    const isRefresh = (i) => /^refresh/i.test(action.setupIxsLabels[i] ?? '');
    const create = action.setupIxs.filter((_, i) => !isRefresh(i));
    const refreshes = action.setupIxs.filter((_, i) => isRefresh(i));
    await send(signer, create.length ? [...action.computeBudgetIxs, ...create] : [], `${label} setup`);
    return send(signer, [...action.computeBudgetIxs, ...refreshes, ...action.inBetweenIxs, ...action.lendingIxs, ...action.cleanupIxs], label);
  }
  return { sent, send, sendAction };
}

// The obligation as the program last stored it. Values are only current after refresh_obligation.
export function readObligation(data) {
  const o = Obligation.decode(Buffer.from(data)).toJSON();
  const deposited = BigInt(o.depositedValueSf);
  const debt = BigInt(o.borrowFactorAdjustedDebtValueSf);
  const unhealthy = BigInt(o.unhealthyBorrowValueSf);
  const borrow = o.borrows.find((b) => b.borrowReserve === USDC.reserve);
  const deposit = o.deposits.find((d) => d.depositReserve === TSLAX.reserve.toBase58());
  return {
    ltvPct: deposited === 0n ? 0 : Number((debt * 10n ** 9n) / deposited) / 1e7,
    depositedValueUsd: Number(deposited) / Number(SF),
    debtValueUsd: Number(debt) / Number(SF),
    unhealthyBorrowValueUsd: Number(unhealthy) / Number(SF),
    healthy: debt < unhealthy,
    // Debt in atomic USDC, rounded up: a fraction of a unit still has to be repaid.
    debtUsdcAtomic: borrow ? ((BigInt(borrow.borrowedAmountSf) + SF - 1n) / SF).toString() : '0',
    collateralCTokensAtomic: deposit ? String(deposit.depositedAmount) : '0',
  };
}

export async function fetchObligation(rpc, obligationAddress) {
  const acct = await rpc.getAccountInfo(obligationAddress, { encoding: 'base64' }).send();
  return readObligation(Buffer.from(acct.value.data[0], 'base64'));
}

export async function loadMarket(url, rpc) {
  await restampScope(url, TSLAX.scopePrices, SCOPE_ENTRIES);
  const market = await KaminoMarket.load(rpc, TSLAX.market.toBase58(), DEFAULT_RECENT_SLOT_DURATION_MS);
  const tslax = market.getReserveByAddress(address(TSLAX.reserve.toBase58()));
  const usdc = market.getReserveByAddress(address(USDC.reserve));
  if (tslax.state.config.tokenInfo.scopeConfiguration.priceFeed !== usdc.state.config.tokenInfo.scopeConfiguration.priceFeed) {
    throw new Error('TSLAx and USDC reserves read different Scope accounts; restamp both');
  }
  return { market, tslax, usdc };
}

// A fresh signer with SOL for fees.
export async function fundedSigner(rpc, signer) {
  const s = signer ?? (await generateKeyPairSigner());
  await rpc.requestAirdrop(s.address, lamports(2_000_000_000n)).send();
  return s;
}

export async function setTokenBalance(url, owner, mint, amount, tokenProgram) {
  await rawRpc(url, 'surfnet_setTokenAccount', [owner, mint, { amount: Number(amount) }, tokenProgram]);
}

// Refresh both reserves and the obligation in one transaction, so the program recomputes and
// stores the obligation's values. Returns the send result.
export async function refreshObligation({ url, market, owner, payer, sender, label = 'refresh' }) {
  await restampScope(url, TSLAX.scopePrices, SCOPE_ENTRIES);
  await market.reload();
  const obligation = await market.getObligationByWallet(owner, new VanillaObligation(PROGRAM_ID));
  const action = await KaminoAction.buildRefreshObligationTxns({ kaminoMarket: market, payer, obligation, currentLedgerInstant: await ledger(url) });
  return sender.sendAction(payer, action, label);
}

// Deposit `collateral` TSLAx from a fresh wallet and borrow USDC up to `fraction` of the SDK's max
// borrow amount; then refresh so the obligation stores its post-borrow LTV.
export async function openPosition({ url, rpc, market, tslax, usdc, sender, collateral = 100, collateralAtomic: exact, fraction = 0.998 }) {
  const owner = await fundedSigner(rpc);
  const collateralAtomic = exact != null ? BigInt(exact) : BigInt(Math.round(collateral * 1e8));
  await setTokenBalance(url, owner.address, TSLAX.mint.toBase58(), collateralAtomic, TOKEN_2022);

  const deposit = await KaminoAction.buildDepositTxns({
    kaminoMarket: market,
    amount: collateralAtomic.toString(),
    reserveAddress: tslax.address,
    owner,
    obligation: new VanillaObligation(PROGRAM_ID),
    useV2Ixs: true,
    scopeRefreshConfig: undefined,
    includeAtaIxs: true,
    requestElevationGroup: false,
    initUserMetadata: { skipInitialization: false, skipLutCreation: true },
    currentLedgerInstant: await ledger(url),
  });
  await sender.sendAction(owner, deposit, 'deposit');

  await restampScope(url, TSLAX.scopePrices, SCOPE_ENTRIES);
  await market.reload();
  const obligation = await market.getObligationByWallet(owner.address, new VanillaObligation(PROGRAM_ID));
  if (!obligation) throw new Error('obligation not found after deposit');
  const maxBorrow = obligation.getMaxBorrowAmountV2(market, usdc.address, await ledger(url));
  const borrowAtomic = BigInt(maxBorrow.mul(fraction).floor().toFixed(0));
  console.error(`max borrow ${maxBorrow.toFixed(0)} atomic USDC; borrowing ${borrowAtomic}`);
  const borrow = await KaminoAction.buildBorrowTxns({
    kaminoMarket: market,
    amount: borrowAtomic.toString(),
    reserveAddress: usdc.address,
    owner,
    obligation,
    useV2Ixs: true,
    scopeRefreshConfig: undefined,
    includeAtaIxs: true,
    requestElevationGroup: false,
    initUserMetadata: { skipInitialization: true, skipLutCreation: true },
    currentLedgerInstant: await ledger(url),
  });
  await sender.sendAction(owner, borrow, 'borrow');
  await refreshObligation({ url, market, owner: owner.address, payer: owner, sender, label: 'refresh after borrow' });

  const after = await fetchObligation(rpc, obligation.obligationAddress);
  return {
    owner,
    obligation: obligation.obligationAddress,
    maxLtvPct: tslax.state.config.loanToValuePct,
    collateralAtomic: collateralAtomic.toString(),
    borrowedUsdcAtomic: borrowAtomic.toString(),
    after,
  };
}

// A lender deposits USDC into the USDC reserve (no obligation; it receives cUSDC). Used when the
// reserve's available liquidity is too small for the position's borrow.
export async function supplyUsdc({ url, rpc, market, usdc, sender, amountAtomic }) {
  const lender = await fundedSigner(rpc);
  await setTokenBalance(url, lender.address, USDC.mint, amountAtomic, TOKEN_PROGRAM);
  const action = await KaminoAction.buildDepositReserveLiquidityTxns({
    kaminoMarket: market,
    amount: amountAtomic.toString(),
    reserveAddress: usdc.address,
    owner: lender,
    obligation: new VanillaObligation(PROGRAM_ID),
    scopeRefreshConfig: undefined,
    includeAtaIxs: true,
    currentLedgerInstant: await ledger(url),
  });
  const r = await sender.sendAction(lender, action, 'lender deposit');
  await market.reload();
  return { lender: lender.address, tx: r.sig, amountAtomic: amountAtomic.toString() };
}
