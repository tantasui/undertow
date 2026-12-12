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
  "mint": "<TSLAx mint>",
  "collateralDecimals": 0,                 // read from the mint; used for display only
  "market": "<Kamino lending market>",
  "reserve": "<TSLAx reserve>",
  "forkSlot": 0,                           // slot the fork started from
  "programs": {
    "klend": "<Kamino lending program id>",
    "swap": "<program id of the pool the collateral is sold into>"
  },
  "position": {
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
      "oracle": {
        "account": "<oracle account the reserve reads>",
        "priceBefore": 0,                  // read before the overwrite
        "priceWritten": 0,                 // what was written
        "priceReadByReserve": 0,           // read back from the reserve after refresh
        "refreshTx": "<refresh sig>"
      },
      "start": {                           // after the shock, before any liquidation
        "debtUsdcAtomic": "0",
        "healthy": false                   // false = liquidatable
      },
      "rounds": [
        {
          "liquidateTx": "<sig>",
          "sellTx": "<sig>",
          "pool": "<pool address>",
          "repaidUsdcAtomic": "0",
          "collateralSeizedAtomic": "0",
          "usdcFromSaleAtomic": "0",       // USDC received, net of the pool's swap fee
          "otherCostsUsdcAtomic": "0",     // any cost not already netted out of the sale; "0" if none
          "debtAfterUsdcAtomic": "0",      // obligation debt after this round
          "healthyAfter": false            // obligation healthy after this round?
        }
      ],
      "stopReason": "repaid | healthy | unprofitable | collateral-exhausted | not-liquidatable | error"
    }
  ],
  "reported": {                            // what the runner computed; verify recomputes and compares
    "t1ShockPct": null,                    // null = not reached at any tested shock
    "t2ShockPct": null,
    "badDebtUsdcAtomic": { "10": "0" }     // one entry per tested shock
  }
}
```

The definitions of profit, T1, T2 and bad debt are in [CLAIMS.md](CLAIMS.md#definitions). The test fixture `test/fixtures/synthetic-run.json` is a made-up example of this shape, used only by `npm test`.
