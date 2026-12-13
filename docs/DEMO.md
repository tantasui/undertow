# Demo script (3:00)

It follows the attack gallery: headline number, one liquidation live, the sweep, verify it yourself, the limits. Every number on screen and in the voice-over comes from `results/` after `npm run verify` shows **pass**. Fill each `[from results]` from the README gallery, not from memory.

Before recording:
- Confirm the required length and format on the Superteam Earn listing.
- `npm run verify` shows pass for every claim you mention. Drop any claim that is not run or failing from the script; don't talk around it.
- Terminal font at 18 pt or larger; README and viewer open in tabs.
- The live run is a real run. If it fails on camera, keep the take or switch to the recorded logs and say "this is the recorded run".

| Time | Screen | Voice-over |
| --- | --- | --- |
| 0:00–0:20 | README headline sentence | "When US markets close, the oracle holds Friday's price, and a tokenized-stock loan can't be liquidated until Monday's open. We ran real Kamino liquidations on a fork of Solana mainnet to see what happens then. A max-LTV TSLAx loan the size of Kamino's whole TSLAx reserve can't be liquidated at a profit after a 16% gap; a 100-TSLAx loan holds until 30%." |
| 0:20–1:05 | Terminal: fork start, position opened, oracle overwritten, refresh shows the new price | "This is a local fork of mainnet at slot [from results]. We open a TSLAx loan at Kamino's maximum loan-to-value, [from results]%. Then we write a [from results]% lower price into the oracle account the reserve reads. After a refresh, the reserve reads it back: [from results]." |
| 1:05–1:40 | Terminal: one round, the liquidation and the sale, then the log line `Instruction: LiquidateObligationAndRedeemReserveCollateral` | "One round: the real Kamino liquidation instruction repays [from results] USDC and seizes [from results] TSLAx. We sell that through [pool from results], a real pool copied from mainnet. It returns [from results] USDC, a profit of [from results]. The next round sells into the pool this sale just moved." |
| 1:40–2:15 | README gallery: the sweep summary, then the round rows at T1 and T2 | "Across the sweep, at 16, 18, 20, 25 and 30%: at [T1]%, a round loses money, so a rational liquidator stops. At [T2]%, debt is stranded: [from results] USDC left in an unhealthy loan that no liquidator can clear at a profit. The collateral behind it is still worth [from results] at the oracle price, so it is not a loss on the books yet; the lender carries it until the price recovers or liquidity returns. Each row links to its transaction log." |
| 2:15–2:40 | Terminal: `npm run verify`, the claims table turning to pass; open one log file | "You don't have to trust the video. npm run verify re-derives every number from the recorded rounds and checks every transaction log. It runs offline, with no key, and writes this table." |
| 2:40–3:00 | README Limits section | "The limits: one local validator, so no MEV and no competing liquidators. On-chain pools only, no off-chain RFQ. A synthetic position, not real borrowers. And the fork copies mainnet on first read, so a rerun on another day starts from a different market. Data by Coingecko API." |

If the oracle override did not work and the fallback (Kamino health overrides) was used, the 0:20–1:05 segment says that instead, in the same words the README uses.
