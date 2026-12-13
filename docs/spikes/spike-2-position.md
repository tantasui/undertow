# Spike 2: can we open a TSLAx loan at Kamino's max LTV on the fork?

Status: **answered: yes.** A fresh wallet deposited 100 TSLAx into the xStocks Market and borrowed USDC. The loan ended at **54.89% LTV against the reserve's 55% limit**. That LTV is read from the obligation account after a refresh-only transaction. Claim (a) in [CLAIMS.md](../CLAIMS.md) passes.

## Fork run (2026-12-13)

Run: `node scripts/spike/open-position.mjs` (defaults `--collateral 100 --fraction 0.998`) on `surfpool start --network mainnet` (Surfpool 1.2.1). The fork was at slot 481,062,428 when the run started.

| | Value |
| --- | --- |
| Obligation | `9QmaYuBbQb168TT5NeCNvp8D3LwhsLgE5haVR3B2cKEh` (vanilla, no elevation group) |
| Collateral | 100 TSLAx (`10000000000` atomic, 8 decimals) at $349.27 |
| Max LTV (TSLAx reserve config) | 55% |
| Debt after borrow | `19173452576` atomic USDC (about 19,173.45 USDC) |
| LTV after the refresh | **54.8900001%** |

Five transactions, all successful, logs in `logs/`:

| Step | Instructions | Signature |
| --- | --- | --- |
| Deposit setup | `InitUserMetadata`, `InitObligation` (the TSLAx token account already exists from funding) | [33Urqjz3…](../../logs/33Urqjz3cnTQVQ9632cVLZrnn34aZP8UNb166hCR6skxk7uNF9kWHR1vMAnWCajp3RwiyepcT1jPh726ooXwy376.log) |
| Deposit | `RefreshReserve`, `RefreshObligation`, `DepositReserveLiquidityAndObligationCollateralV2` | [3mTzSfeg…](../../logs/3mTzSfegxQxxAXZNcTJ9JAD9ivE5jxZs31wcv8fSQnT8MTsHn2m8zsZ2WyBPFUvUNNw3Aokjsbh5b2fSaXAJGUdH.log) |
| Borrow setup | create USDC ATA, `InitObligationFarmsForReserve` (USDC debt farm) | [4q9mtiNB…](../../logs/4q9mtiNBgSEQgCuxYur6bYxSJYbyHPjMy1LSCneHE3tX5kQDvC3429n8vyEGEr5B8yxejwQJTDg3cWSJp39KKjUP.log) |
| Borrow | refresh both reserves and the obligation, `BorrowObligationLiquidityV2` (and the farm's `SetStakeDelegated`) | [3Zg2Q8Bz…](../../logs/3Zg2Q8BzSbDYpuU7vHsAGdnwvETaxRsGHKwZvWvu3Yp9JNKTd2Bft5YRUJswuyvw6CuzXTKuctf9fcUoxgfAazKu.log) |
| Refresh only | refresh both reserves, the obligation and its USDC farm, so the program stores the post-borrow LTV | [3qnNcRPX…](../../logs/3qnNcRPXpgngeL2ndyzpEvN8hJko4wce3gb4EYxbSzMtoVgYLFT7H6PJdYnRoQQZq6TQ2mJK4FXGbvWvEB19TCDx.log) |

The borrow amount is 99.8% of the SDK's `getMaxBorrowAmountV2`. The extra 0.2% headroom covers interest accrued between the quote and the transaction. The LTV is `borrowFactorAdjustedDebtValueSf / depositedValueSf` from the obligation account. USDC's borrow factor is 100%, so this equals the plain debt-to-collateral ratio.

## What it took (for the sweep runner)

- **Funding Token-2022 collateral**: `surfnet_setTokenAccount(owner, mint, {amount}, TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb)` creates the TSLAx ATA with the balance.
- **Fresh prices**: the USDC reserve allows a price age of 180 s and TSLAx 300 s, and the fork clock moves on while Scope's stored timestamps don't. `restampScope` sets the slot and timestamp of entries 338, 273, 13 and 456 to the fork clock before every transaction and leaves the values alone. Both reserves read the same Scope account; the script checks this.
- **Refreshes in the same transaction as the action**: klend rejects a deposit with `ObligationStale` (6017) if `refresh_obligation` ran in an earlier slot. The SDK lists the refreshes among the setup instructions. The script sends account creation first, then the refreshes together with the deposit or borrow.
- **Reset a reserve together with its token accounts**: a second run that reset only the reserve accounts panicked inside the borrow (`attempt to subtract with overflow`, `lending_checks.rs:493`, after the USDC transfer). The reserve's books were back at mainnet, but its vault still had the earlier run's USDC missing. `resetReserve` in `scripts/lib/fork.mjs` now refetches the reserve, its liquidity and fee vaults, its collateral mint and collateral vault, and its farms. The saved run above used it.
- **SDK**: `@kamino-finance/klend-sdk` 14.0.2 with `@solana/kit` 8.3.0. Loading the market through the fork takes about 12 s.

## Consequences for the plan (arithmetic from the config, not results)

- At 54.89% LTV with a 65% liquidation threshold, the loan becomes liquidatable once TSLAx falls by more than 1 − 54.89/65 ≈ **15.55%**. The sweep's smallest gap, 16%, clears that by about 0.45 pp. At 16% the LTV is 54.89 / 0.84 ≈ 65.35%.
- The xStocks Market's close factor is **20%** (`liquidationMaxDebtCloseFactorPct`), not the 25% the PRD and the first README draft said. The README now says 20%.
- The oracle override in `results/tslax.json` (fork slot 480,516,489) and this position (481,062,428) come from different fork sessions. Spike 3 has to shock the price *after* opening the position, on one fork.

## Next step

Spike 3: in one fork session, open the position, apply the 16% gap, run one `liquidate_obligation_and_redeem_reserve_collateral` and sell the seized TSLAx into a real pool. That covers claims (c) and (d). It also tests whether a liquidation executes while `HEURISTIC_CHECKED` is unset, which so far is inferred from the source only.
