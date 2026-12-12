# Spike 1: which account does the TSLAx reserve read its price from?

Status: **account found; the overwrite on the fork is not run yet.**
Read from Solana mainnet on 2026-12-12 (a Saturday) at slots 480,490,561 to 480,490,726. Nothing here comes from a fork run.

## Answer

The TSLAx reserve reads one account, the **Scope price feed `3t4JZcueEzTbVP6kLxXrL3VpWx45jDer4eqysweBchNH`**, owned by the Scope program `HFn8GnPADiny6XqUoWE8uRPPxb29ikn4yTuPa9MF2fWJ`. It uses entry **338** for the price and entry **273** for the TWAP. The reserve has no Pyth or Switchboard feed.

| Item | Value |
| --- | --- |
| Market | Kamino xStocks Market `5wJeMrUYECGq41fxRESKALVcHnNX26TAWy4W98yULsua` |
| TSLAx reserve | `5iTiczqgUegqA3PpoNpotizMbY9n1sRWr3oL6igKvWuf` (owner `KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD`) |
| TSLAx mint | `XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB`, **Token-2022**, 8 decimals |
| Scope price chain | `[338]` |
| Scope TWAP chain | `[273]` |
| Price at read | entry 338 = $349.27, entry 273 = $349.27 |

### What feeds entry 338

```
338 CappedFloored            -> $349.27
├─ source 337 MostRecentOf   (max divergence 500 bps, sources max age 600 s)
│   ├─ 272 ChainlinkX        $349.27   source account 1AHkxev9GKjv74Qyw1zjna5GRmWDpVK6NHxLK9riPmH
│   └─ 336 PythLazer         $351.27
├─ cap   272 ChainlinkX
└─ floor 272 ChainlinkX
273 ScopeTwap1h of 272 (Chainlink)
```

The cap and the floor are both the Chainlink entry, so the price Kamino uses is pinned to **Chainlink**. The Pyth Lazer price is clipped to it. That matches the reports that xStock feeds come from Chainlink.

## Reserve config that matters for Undertow

| Field | Value | Meaning |
| --- | --- | --- |
| `loanToValuePct` | 55 | max LTV when borrowing |
| `liquidationThresholdPct` | 65 | liquidatable above this LTV |
| liquidation bonus | 500 to 1000 bps | 5% to 10% |
| `badDebtLiquidationBonusBps` | 99 | |
| `maxAgePriceSeconds` / `maxAgeTwapSeconds` | 300 / 300 | a written price must carry a fresh timestamp |
| `maxTwapDivergenceBps` | 500 | price more than 5% from the TWAP fails the TWAP check |
| `heuristic` | lower 3000, upper 5200, exp 1 | price outside **$300.0 to $520.0** fails the heuristic check |

## What the Kamino source says about the checks

From [`utils/prices/checks.rs`](https://github.com/Kamino-Finance/klend/blob/master/programs/klend/src/utils/prices/checks.rs) and [`state/last_update.rs`](https://github.com/Kamino-Finance/klend/blob/master/programs/klend/src/state/last_update.rs):

- A failed TWAP or heuristic check does **not** abort the reserve refresh. The price is still stored, and the failed check's status flag is left unset.
- Deposits and borrows require **all** flags (`ALL_CHECKS`).
- Liquidation (`assert_obligation_liquidatable`) requires only `LIQUIDATION_CHECKS`: price loaded, price age checked, price usage allowed. **The TWAP and heuristic checks are not required to liquidate.**

So on paper, a liquidation should still go through at a price below $300 or more than 5% from the TWAP. **Not tested yet.**

## Consequences for the plan (arithmetic from the config, not results)

- **The 5% and 10% gaps will not liquidate anything.** A position at 55% LTV only crosses the 65% threshold after a drop of 1 − 55/65 ≈ **15.4%** (assuming no elevation group and a USDC price of $1). At 5% and 10% the obligation stays healthy, and the gallery will show "no liquidation attempted". Add gaps between 15% and 20% (for example 16%, 18%), or open the position closer to the threshold.
- **Every liquidating gap is below the heuristic floor.** $300 is 14.1% under $349.27, so any gap of 15.4% or more is also outside the heuristic band. If the source reading above is right, that doesn't stop liquidation, but the run should record which status flags were set.
- **The overwrite on the fork**: write entry 338 (and 273, to keep the TWAP check passing) in the Scope account with `surfnet_setAccount`. Each entry is 56 bytes after a 40-byte header: `value u64 | exp u64 | last_updated_slot u64 | unix_timestamp u64 | generic 24 bytes`, little-endian.
  - entry 338 starts at byte **18,968**
  - entry 273 starts at byte **15,328**
  - set `exp` = 15, `value` = price × 10^15, and the timestamp and slot to the fork's current clock, or the price-age check fails

## Next step (the rest of Spike 1)

On a Surfpool fork: overwrite entry 338 (and 273) at a 20% gap, send `refresh_reserve` for the TSLAx reserve, read back `liquidity.marketPriceSf`, and save the transaction log. That run fills claim (b) in [CLAIMS.md](../CLAIMS.md). Fallback if the write is rejected: Surfpool's Kamino health overrides, stated in the README.
