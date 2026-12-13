# Results format (`undertow/run@1`)

The runner writes one JSON file per asset to `results/` and one log file per transaction to `logs/<signature>.log`. `npm run verify` reads only these. Every value comes from the fork: read from an account or a transaction, never typed in.

## Rules

- **Amounts** are integer strings in atomic units (USDC has 6 decimals), so the arithmetic is exact. Prices are plain numbers in USD.
- **Logs**: `logs/<signature>.log` holds the transaction's `meta.logMessages` from `getTransaction`, one message per line, unedited.
- **Rounds** are listed in the order they executed. If the runner stops at the first unprofitable round, that round is still recorded.

## Shape

```jsonc
{
  "schema": "undertow/run@1",
  "asset": "TSLAx",
  "label": "TSLAx, 100 TSLAx collateral",  // optional: which size this file is (the runner writes one file per size)
  "mint": "<TSLAx mint>",
  "collateralDecimals": 0,                 // read from the mint; used for display only
  "market": "<Kamino lending market>",
  "reserve": "<TSLAx reserve>",
  "forkSlot": 0,                           // fork slot when the run started (state is copied from mainnet on first read)
  "programs": {
    "klend": "<Kamino lending program id>",
    "scope": "<Scope oracle program id>",
    "swap": "<program id of the pool the collateral is sold into>"
  },
  "position": {                            // optional when every shock has its own position (the runner)
    "obligation": "<obligation address>",
    "maxLtvPct": 0,                        // the reserve's loan-to-value limit, read from the reserve
    "ltvPctAfterBorrow": 0,                // the obligation's LTV after the borrow, read from the obligation
    "collateralAtomic": "0",
    "debtUsdcAtomic": "0",
    "txs": ["<deposit sig>", "<borrow sig>"]
  },
  "shocks": [
    {
      "shockPct": 10,
      "forkSlot": 0,                       // fork slot after this shock's reset (each shock starts from mainnet state)
      "collateralAtomic": "0",
      "lenderDeposit": {                   // only if the USDC reserve could not lend enough: a lender deposited first
        "usdcAtomic": "0", "availableBeforeAtomic": "0", "tx": "<sig>"
      },
      "position": { },                     // same shape as the top-level position; claim (a) checks every one
      "oracle": {
        "account": "<oracle account the reserve reads>",
        "entries": { "price": 338, "twap": 273 }, // Scope entries written (twap null if not written)
        "priceBefore": 0,                  // read before the overwrite
        "priceWritten": 0,                 // what was written
        "priceReadByReserve": 0,           // read back from the reserve after refresh
        "reserveFlagsAfterRefresh": [],    // price checks the reserve set, e.g. "PRICE_AGE_CHECKED"
        "refreshTx": "<refresh sig>"
      },
      // Everything below is written by the runner once a position exists. A shock with only
      // "oracle" (as from scripts/spike/oracle-override.mjs) counts as "not run" for claims (a), (c) to (g).
      "poolAlignment": {                   // arbitrage before liquidating: sell TSLAx until the pool price equals the oracle's
        "pool": "<pool address>",
        "targetPriceUsd": 0, "priceBeforeUsd": 0, "priceAfterUsd": 0,
        "tslaxSoldAtomic": "0", "usdcReceivedAtomic": "0",
        "txs": ["<sig>"]                   // one per step; each step moves the price at most 5%
      },
      "start": {                           // after the shock, before any liquidation
        "debtUsdcAtomic": "0",
        "healthy": false,                  // false = liquidatable
        "collateralValueUsd": 0            // the obligation's collateral at the shocked oracle price (read after refresh)
      },
      "rounds": [
        {
          "liquidateTx": "<sig>",
          "sellTx": "<sig>",               // or "sellTxs": [...] when the sale took several steps
          "saleFailedTx": "<sig>",         // only if the pool ran out of liquidity mid-sale (log shows LiquidityInsufficient)
          "collateralUnsoldAtomic": "0",   // collateral the pool could not take; counted as worth 0 in the profit
          "pool": "<pool address>",
          "repaidUsdcAtomic": "0",
          "collateralSeizedAtomic": "0",
          "usdcFromSaleAtomic": "0",       // USDC received, net of the pool's swap fee
          "otherCostsUsdcAtomic": "0",     // any cost not already netted out of the sale; "0" if none
          "debtAfterUsdcAtomic": "0",      // obligation debt after this round
          "healthyAfter": false,           // obligation healthy after this round?
          "collateralValueUsdAfter": 0     // collateral left, at the oracle price, after this round
        }
      ],
      "stopReason": "repaid | healthy | unprofitable | collateral-exhausted | not-liquidatable | round-limit | error"
      // round-limit and error mean the liquidation was cut short (a spike that runs one round, or
      // a failure): the rounds still count for claims (c) and (d), but the shock is left out of T1, T2 and stranded debt.
    }
  ],
  "reported": {                            // what the runner computed; verify recomputes and compares
    "t1ShockPct": null,                    // null = not reached at any tested shock
    "t2ShockPct": null,
    "strandedDebtUsdcAtomic": { "10": "0" }     // one entry per tested shock
  }
}
```

The definitions of profit, T1, T2 and stranded debt are in [CLAIMS.md](CLAIMS.md#definitions). The test fixture `test/fixtures/synthetic-run.json` is a made-up example of this shape, used only by `npm test`.
