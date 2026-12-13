# Claims

Every claim Undertow makes, the mark it must hit, and the command that checks it. `npm run verify` rewrites the **status** column from the recorded results. Nobody edits it by hand.

Status means:
- **pass**: the recorded run meets the pass mark, and every transaction the numbers rest on has a successful log.
- **fail**: a run is recorded and does not meet the mark, or a log it needs is missing or failed.
- **not run**: nothing recorded yet.

`verify` re-derives every number from the recorded rounds and checks the transaction logs. It runs offline and needs no key. It does **not** re-execute the transactions. Re-executing from recorded account fixtures (`npm run replay`) depends on Spike 4 and does not exist yet.

| Claim | Pass mark | Command | Log file | Status |
| --- | --- | --- | --- | --- |
| (a) A TSLAx position can be opened at max LTV on the fork | LTV after the borrow is at most the reserve's max LTV and no more than 0.5 percentage points below it; every deposit and borrow transaction has a successful Kamino log | `npm run verify -- --claim a` | `results/*.json` → `position.txs` → `logs/<sig>.log` | pass |
| (b) Overwriting the oracle account changes the price the reserve reads | At every shock, the written price is within 0.1% of `priceBefore × (1 − shock)`, the reserve reads that price back within 0.1% after a refresh, and the refresh transaction succeeded | `npm run verify -- --claim b` | `shocks[].oracle.refreshTx` → `logs/<sig>.log` | pass |
| (c) A real Kamino liquidation executes | At least one `LiquidateObligationAndRedeemReserveCollateral` transaction has a successful Kamino log | `npm run verify -- --claim c` | `shocks[].rounds[].liquidateTx` → `logs/<sig>.log` | pass |
| (d) Seized collateral sells through a real pool | At least one sale through a recorded pool address has a successful log from the pool's program and returned more than 0 USDC | `npm run verify -- --claim d` | `shocks[].rounds[].sellTx` → `logs/<sig>.log` | pass |
| (e) T1: the smallest tested shock where a liquidation round loses money | T1 recomputed from the recorded rounds equals the reported T1; every round has successful liquidation and sale logs | `npm run verify -- --claim e` | `reported.t1ShockPct`, all round logs | pass |
| (f) T2: the smallest tested shock where debt is stranded (no liquidator can clear it at a profit) | T2 recomputed from the recorded rounds equals the reported T2; every round has successful liquidation and sale logs | `npm run verify -- --claim f` | `reported.t2ShockPct`, all round logs | pass |
| (g) Stranded debt at each tested shock | Stranded debt recomputed for every tested shock equals the reported figure to the last atomic unit of USDC | `npm run verify -- --claim g` | `reported.strandedDebtUsdcAtomic`, all round logs | pass |

## Definitions

- **Liquidator profit** for a round = USDC received from the sale (already net of the pool's swap fee) − USDC repaid − any other cost recorded in `otherCostsUsdcAtomic`. If the pool runs out of liquidity mid-sale, the collateral left unsold counts as worth 0: there is nowhere on the fork to sell it.
- **Profitable prefix**: the rounds at one shock, in order, up to the first round with profit below zero.
- **T1** = the smallest tested shock where any round's profit is below zero.
- **Stranded debt** at a shock = the debt left after the profitable prefix, **if the obligation is still unhealthy** at that point; otherwise 0. It is debt no liquidator can clear at a profit. It is not a loss on the lender's books: the collateral still backing it can be worth more than the debt at the oracle price, and the gallery shows that value. The lender carries the debt until the price recovers or liquidity returns. If a partial liquidation makes the obligation healthy again, the debt left is an ordinary collateralised loan, not a loss, and is not counted.
- **T2** = the smallest tested shock where stranded debt is above zero.
- T1 and T2 are only as fine as the tested shock list. "T1 = 20%" means a round lost money at 20% and at no smaller tested shock. It does not mean 19% is safe.

## Last verify run

<!-- verify:start -->
- (a) **pass**: results/tslax-100.json: 5 positions, LTV 54.8900003% to 54.8900004% vs max 55%; all transactions succeeded | results/tslax-reserve.json: 5 positions, LTV 54.8900005% to 54.8900007% vs max 55%; all transactions succeeded
- (b) **pass**: results/tslax-100.json: reserve read the written price at 5 shocks (within 0.1%) | results/tslax-reserve.json: reserve read the written price at 5 shocks (within 0.1%)
- (c) **pass**: results/tslax-100.json: 10 of 10 liquidation transactions succeeded | results/tslax-reserve.json: 5 of 5 liquidation transactions succeeded
- (d) **pass**: results/tslax-100.json: 10 sales succeeded through 1 pool(s): 8aDaBQkTrS6HVMjyc6EZebgdiaXhLYGriDWKWWp1NpFF | results/tslax-reserve.json: 5 sales succeeded through 1 pool(s): 8aDaBQkTrS6HVMjyc6EZebgdiaXhLYGriDWKWWp1NpFF
- (e) **pass**: results/tslax-100.json: T1 = 30% | results/tslax-reserve.json: T1 = 16%
- (f) **pass**: results/tslax-100.json: T2 = 30% | results/tslax-reserve.json: T2 = 16%
- (g) **pass**: results/tslax-100.json: 16%: 0 USDC; 18%: 0 USDC; 20%: 0 USDC; 25%: 0 USDC; 30%: 9,817.066346 USDC | results/tslax-reserve.json: 16%: 1,137,863.973196 USDC; 18%: 1,137,867.586543 USDC; 20%: 1,137,865.879554 USDC; 25%: 1,137,876.997839 USDC; 30%: 1,137,866.891018 USDC
<!-- verify:end -->
