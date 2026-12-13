# Spike 3: one real liquidation and one real sale

Status: **answered: yes.** In one fork session, a max-LTV TSLAx loan was shocked 16% and liquidated once by a fresh liquidator through Kamino's `LiquidateObligationAndRedeemReserveCollateralV2`. The seized TSLAx was then sold into the deepest public TSLAx/USDC pool, a Raydium CLMM. Claims (c) and (d) in [CLAIMS.md](../CLAIMS.md) pass, and (a) and (b) pass on the same run.

The liquidation went through even though the TSLAx refresh logged `PriceIsLowerThanHeuristic` and left `HEURISTIC_CHECKED` unset. Spike 1 had only inferred this from the source.

## Fork run (2026-12-13)

Run: `node scripts/spike/liquidate-once.mjs --shock 16`, Surfpool 1.2.1, fork clock at slot 481,069,715 when the run started. The run's results file is [`docs/spikes/spike-3-results.json`](spike-3-results.json) (it was `results/tslax.json` until the sweep replaced it).

| Step | What the fork returned |
| --- | --- |
| Position | 100 TSLAx collateral, 19,173.321664 USDC debt, LTV 54.89% (max 55%) |
| Shock | Scope entries 338 and 273 set from $349.27 to $293.3868; the reserve read $293.3868 back |
| After the shock | LTV 65.35% against a 65% liquidation threshold: liquidatable. Debt 19,173.321718 USDC (interest accrued since the borrow) |
| Liquidation | Repaid **3,834.664343 USDC**: 20% of the debt, the market's close factor. Bonus 500 bps (the reserve minimum). Kamino's protocol fee took 32,668,836 collateral units, half the bonus (`protocolLiquidationFeePct` 50). The liquidator received **13.39577391 TSLAx** |
| Sale | All 13.39577391 TSLAx into Raydium CLMM `8aDaBQkTrS6HVMjyc6EZebgdiaXhLYGriDWKWWp1NpFF` (`SwapV2`, 0.1% fee tier): **4,712.240552 USDC**, exactly the SDK's quote. Pool price $352.400 → $351.823 |
| After the round | Debt 15,338.658046 USDC, LTV 60.59%: healthy again, so a real liquidator would stop here |
| Liquidator profit | 4,712.240552 − 3,834.664343 = **877.576209 USDC** (SOL transaction fees not counted) |

Evidence (logs in `logs/`): [refresh after shock](../../logs/ZKcRF43WPmDGHPFCGg7961thD67Z8f2PkBkNwoXDFjVVEHbFNpwGy1mbHhcyqZifhn6kY39bZUXdgktHxaVEj9c.log), [liquidation](../../logs/ZS9m6ApSEDMqg51Dxb14eRyiEzZ1uHTwV18qs6FGVoAQoweJpjZnRe4YxLhBa5EWhfhtbmsocZfyWSSbf57nnQN.log), [sale](../../logs/5DJQzkja5sHJURZ9ULhcSN8MoM9xBq6kLmbe7ik59Fz95najqEjc2Lmgimau3jiAcvaFYDsGuHyJxrR5Exs3SV7v.log). The results file lists all ten transactions. Amounts come from each transaction's pre/post token balances, not from quotes.

The run stops after one round on purpose (`stopReason: "round-limit"`). Verify and the gallery leave such a shock out of T1, T2 and stranded debt.

## Choosing the pool

Jupiter's public quote API (TSLAx → USDC, 2026-12-13) routed through:

- **GoonFi V2**, a proprietary market maker: 97–100% of small quotes. Its prices come from its operator, not from on-chain liquidity, so on a fork nobody updates it. Left out, like RFQ in the PRD.
- **Raydium CLMM `8aDaBQk…`**, TSLAx/USDC: 64–90% of quotes once GoonFi is excluded, at 10, 100 and 500 TSLAx. Jupiter's 500 TSLAx quote, split across pools, showed a 2.5% price impact.
- Meteora DLMM `8k2c9Ki…`, TSLAx/TSLAqB, then Orca Whirlpool `4hZm9mB…`, TSLAqB/USDC: a two-hop route.
- Orca Whirlpool `9p7abUF…`, TSLAx/USDC: 1–5%.

The spike sells into the Raydium pool directly, per the PRD's fallback ("one route is enough"). Coingecko's token-pools endpoint (Spike 5) should confirm the list.

## What it took (for the sweep runner)

- **Fork clock catch-up**: Surfpool makes slots a little slower than mainnet; during this session the fork fell about 4,200 slots behind mainnet (fork 481,065,709 vs mainnet 481,069,906 when the failure was checked). A reserve refetched from mainnet then has a `lastUpdate` slot ahead of the fork clock, and the deposit fails with `MathOverflow` (`last_update.rs:96`). `catchUpClock` calls `surfnet_timeTravel` to just past the newest reserve slot. Right after a time travel, one Clock read returned the slot index (250,980) instead of the absolute slot. The helper waits until the sysvar shows the target.
- **Pool reset**: `resetPool` refetches the pool, its vaults, observation, bitmap extension and tick arrays, so earlier sales on the fork don't carry over.
- **Amounts from transactions**: `tokenDelta` reads the liquidator's USDC and TSLAx change from each transaction's `preTokenBalances`/`postTokenBalances`.
- **Raydium SDK** `@raydium-io/raydium-sdk-v2` 0.2.88-alpha, reading the pool through the fork RPC (`getPoolInfoFromRpc`). Its web3.js instructions are converted to `@solana/kit` and sent with the same sender as Kamino's.
- Shared code: `scripts/lib/kamino.mjs` (position, refresh, liquidation inputs) and `scripts/lib/raydium.mjs`.

## What this means for the sweep (decision needed)

**The pool did not move with the oracle.** The fork copies mainnet on a Sunday: Chainlink holds Friday's $349.27 while the Raydium pool trades around $352.40. Writing a 16% gap into the oracle leaves the pool at $352.40. So the liquidator bought collateral at $293.39 through Kamino and sold it at about $352 in the pool, a 22.9% profit on the repayment. Kamino's net bonus alone would give about 2.5%.

At a real Monday open, arbitrageurs would push the pool toward the new price before or during liquidations. If the sweep leaves the pool at Friday's level, every gap will look profitable, and T1 and T2 will mostly read "not reached" for the wrong reason.

Arithmetic from the config, not results: with the pool at the oracle price, a liquidator nets about 2.5% per round (5% bonus minus 50% protocol fee) minus the 0.1% swap fee and slippage. A round loses money only once slippage passes about 2.4%. Jupiter put 500 TSLAx at about 2.5% impact across several pools; one round of a 100-TSLAx position sells about 13 TSLAx, so it will not get there. Position size, gallery run 5, decides T1.

**Size**: the reserve holds about 5,960 TSLAx from mainnet depositors, plus this run's 100 on the fork; the deposit limit is 20,000. That total is a natural "whole market" size for the sweep.
