// Helpers for driving a Surfpool fork: JSON-RPC, the clock, account overwrites, Scope prices,
// the Kamino reserve fields Undertow reads, and the refresh_reserve instruction.
// Byte offsets were found against mainnet data on 2026-12-12; see docs/spikes/spike-1-oracle.md.

import { createHash } from 'node:crypto';
import { PublicKey, TransactionInstruction } from '@solana/web3.js';
import { Reserve } from '@kamino-finance/klend-sdk';

export const KLEND = new PublicKey('KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD');
export const SCOPE = new PublicKey('HFn8GnPADiny6XqUoWE8uRPPxb29ikn4yTuPa9MF2fWJ');

export const TSLAX = {
  market: new PublicKey('5wJeMrUYECGq41fxRESKALVcHnNX26TAWy4W98yULsua'),
  reserve: new PublicKey('5iTiczqgUegqA3PpoNpotizMbY9n1sRWr3oL6igKvWuf'),
  mint: new PublicKey('XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB'),
  scopePrices: new PublicKey('3t4JZcueEzTbVP6kLxXrL3VpWx45jDer4eqysweBchNH'),
  priceEntry: 338, // reserve tokenInfo.scopeConfiguration.priceChain[0]
  twapEntry: 273, // reserve tokenInfo.scopeConfiguration.twapChain[0]
};

// Surfpool fetches unknown accounts from its mainnet RPC; the public endpoint sometimes refuses or
// times out ("error sending request"). Those calls are retried a few times with backoff.
export async function rpc(url, method, params = []) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    const body = await res.json();
    if (!body.error) return body.result;
    const remote = /from remote|error sending request|429|Too Many Requests/i.test(JSON.stringify(body.error));
    if (!remote || attempt >= 5) throw new Error(`${method}: ${JSON.stringify(body.error)}`);
    await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
  }
}

export async function getAccount(url, pubkey) {
  const r = await rpc(url, 'getAccountInfo', [pubkey.toBase58(), { encoding: 'base64' }]);
  if (!r.value) throw new Error(`account ${pubkey.toBase58()} not found`);
  return { slot: r.context.slot, lamports: r.value.lamports, owner: r.value.owner, data: Buffer.from(r.value.data[0], 'base64') };
}

// Clock sysvar: slot u64 @0, epoch_start_timestamp i64 @8, epoch u64 @16, leader_schedule_epoch u64 @24, unix_timestamp i64 @32
export async function getClock(url) {
  const { data } = await getAccount(url, new PublicKey('SysvarC1ock11111111111111111111111111111111'));
  return { slot: data.readBigUInt64LE(0), unixTimestamp: data.readBigInt64LE(32) };
}

// Overwrite an account's data on the fork, keeping its lamports and owner.
export async function setAccountData(url, pubkey, account, data) {
  await rpc(url, 'surfnet_setAccount', [pubkey.toBase58(), { lamports: account.lamports, owner: account.owner, data: data.toString('hex') }]);
}

// Nothing cranks Scope on the fork, so its prices age with the fork's clock and Kamino rejects them
// after maxAgePriceSeconds (300 s for TSLAx, 180 s for USDC). This keeps each listed entry's value
// and only moves its slot and timestamp to "now" on the fork.
export async function restampScope(url, scopePk, entries) {
  const account = await getAccount(url, scopePk);
  const clock = await getClock(url);
  let data = account.data;
  for (const i of entries) {
    const e = readScopeEntry(data, i);
    data = writeScopeEntry(data, i, { value: e.value, exp: e.exp, slot: clock.slot, unixTimestamp: BigInt(clock.unixTimestamp) });
  }
  await setAccountData(url, scopePk, account, data);
  return clock;
}

// Drop the fork's copy so the next read fetches the account from mainnet again.
export async function resetAccount(url, pubkey) {
  await rpc(url, 'surfnet_resetAccount', [pubkey.toBase58()]);
}

// Surfpool makes slots a little slower than mainnet, so after a while a reserve refetched from
// mainnet carries a lastUpdate slot ahead of the fork's clock, and klend's slots-elapsed math
// overflows (MathOverflow, last_update.rs). This moves the fork's clock just past the newest
// lastUpdate slot of the given reserves (u64 at byte 16) and waits until the Clock sysvar shows it.
export async function catchUpClock(url, reserves) {
  let newest = 0n;
  for (const r of reserves) {
    const slot = (await getAccount(url, new PublicKey(r.toString()))).data.readBigUInt64LE(16);
    if (slot > newest) newest = slot;
  }
  const target = newest + 2n;
  if ((await getClock(url)).slot >= target) return null;
  await rpc(url, 'surfnet_timeTravel', [{ absoluteSlot: Number(target) }]);
  for (let i = 0; i < 40; i++) {
    const c = await getClock(url);
    if (c.slot >= target) return c.slot;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`fork clock did not reach slot ${target}`);
}

// A reserve's books and its token accounts must agree: klend checks vault balances after every
// transfer. Resetting only the reserve after an earlier run moved tokens leaves them out of step,
// so this refetches the reserve together with its vaults, collateral mint and farms.
export async function resetReserve(url, reservePk) {
  const pk = new PublicKey(reservePk.toString());
  await resetAccount(url, pk);
  const r = Reserve.decode(Buffer.from((await getAccount(url, pk)).data));
  const linked = [r.liquidity.supplyVault, r.liquidity.feeVault, r.collateral.mintPubkey, r.collateral.supplyVault, r.farmCollateral, r.farmDebt]
    .map(String)
    .filter((a) => a !== PublicKey.default.toBase58());
  for (const a of linked) await resetAccount(url, new PublicKey(a));
  return linked;
}

// Scope OraclePrices: discriminator 8 + oracle_mappings 32, then 512 DatedPrice of 56 bytes:
// value u64 | exp u64 | last_updated_slot u64 | unix_timestamp u64 | generic [u8; 24]
const scopeOffset = (i) => 40 + 56 * i;

export function readScopeEntry(data, i) {
  const o = scopeOffset(i);
  const value = data.readBigUInt64LE(o);
  const exp = data.readBigUInt64LE(o + 8);
  return { value, exp, usd: Number(value) / 10 ** Number(exp), slot: data.readBigUInt64LE(o + 16), unixTimestamp: data.readBigUInt64LE(o + 24) };
}

export function writeScopeEntry(data, i, { value, exp, slot, unixTimestamp }) {
  const out = Buffer.from(data);
  const o = scopeOffset(i);
  out.writeBigUInt64LE(value, o);
  out.writeBigUInt64LE(exp, o + 8);
  out.writeBigUInt64LE(slot, o + 16);
  out.writeBigUInt64LE(unixTimestamp, o + 24);
  return out;
}

// Kamino Reserve: last_update.slot u64 @16, stale u8 @24, price_status u8 @25, timestamp u32 @28;
// liquidity.market_price_sf u128 @248 (a fraction scaled by 2^60).
export const PRICE_FLAGS = {
  PRICE_LOADED: 0x01,
  PRICE_AGE_CHECKED: 0x02,
  TWAP_CHECKED: 0x04,
  TWAP_AGE_CHECKED: 0x08,
  HEURISTIC_CHECKED: 0x10,
  PRICE_USAGE_ALLOWED: 0x20,
};
export const LIQUIDATION_CHECKS = PRICE_FLAGS.PRICE_LOADED | PRICE_FLAGS.PRICE_AGE_CHECKED | PRICE_FLAGS.PRICE_USAGE_ALLOWED;

export function readReserve(data) {
  const lo = data.readBigUInt64LE(248);
  const hi = data.readBigUInt64LE(256);
  const marketPriceSf = (hi << 64n) | lo;
  const priceStatus = data[25];
  return {
    lastUpdateSlot: data.readBigUInt64LE(16),
    priceStatus,
    flags: Object.entries(PRICE_FLAGS).filter(([, bit]) => priceStatus & bit).map(([name]) => name),
    priceOkForLiquidation: (priceStatus & LIQUIDATION_CHECKS) === LIQUIDATION_CHECKS,
    marketPriceSf,
    marketPriceUsd: Number(marketPriceSf) / 2 ** 60,
  };
}

const discriminator = (name) => createHash('sha256').update(`global:${name}`).digest().subarray(0, 8);

// refresh_reserve(reserve [w], lending_market, pyth?, switchboard_price?, switchboard_twap?, scope_prices?)
// Missing optional accounts are passed as the program id (Anchor convention).
export function refreshReserveIx({ reserve, market, scopePrices }) {
  const none = { pubkey: KLEND, isSigner: false, isWritable: false };
  return new TransactionInstruction({
    programId: KLEND,
    keys: [
      { pubkey: reserve, isSigner: false, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: false },
      none,
      none,
      none,
      { pubkey: scopePrices, isSigner: false, isWritable: false },
    ],
    data: discriminator('refresh_reserve'),
  });
}
