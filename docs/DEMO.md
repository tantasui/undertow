# Demo script (3:00)

It follows the attack gallery: headline number, one liquidation live, the sweep, verify it yourself, the limits. Every number on screen and in the voice-over comes from `results/` after `npm run verify` shows **pass**.

The figures below are filled in from `results/tslax-100.json` and `results/tslax-reserve.json` as verified on 2026-12-14 (7/7 claims pass). The live segments use the **100-TSLAx run at the 30% gap**, because its round 1 is a single liquidation and a single sale, so it reads cleanly on camera. If you re-run the sweep before recording, re-read these numbers off the README gallery rather than reusing the ones here.

Before recording:
- Confirm the required length and format on the Superteam Earn listing.
- `npm run verify` shows pass for every claim you mention. Drop any claim that is not run or failing from the script; don't talk around it.
- Terminal font at 18 pt or larger; README and viewer open in tabs.
- The live run is a real run. If it fails on camera, keep the take or switch to the recorded logs and say "this is the recorded run".

| Time | Screen | Voice-over |
| --- | --- | --- |
| 0:00–0:20 | README headline sentence | "When US markets close, the oracle holds Friday's price, and a tokenized-stock loan can't be liquidated until Monday's open. We ran real Kamino liquidations on a fork of Solana mainnet to see what happens then. A max-LTV TSLAx loan the size of Kamino's whole TSLAx reserve can't be liquidated at a profit after a 16% gap; a 100-TSLAx loan holds until 30%." |
| 0:20–1:05 | Terminal: fork start, position opened, oracle overwritten, refresh shows the new price | "This is a local fork of mainnet at slot 481,097,075. We open a TSLAx loan at Kamino's maximum loan-to-value: the reserve caps it at 55%, and the loan opens at 54.89%. Then we write a 30% lower price into the oracle account the reserve reads — 349.27 dollars becomes 244.489. After a refresh, the reserve reads it back: 244.489, with the price checks still passing." |
| 1:05–1:40 | Terminal: one round, the liquidation and the sale, then the log line `Instruction: LiquidateObligationAndRedeemReserveCollateral` | "One round: the real Kamino liquidation instruction repays 3,834.79 USDC and seizes 16.467 TSLAx. We sell that through Raydium CLMM pool 8aDaBQ…1NpFF, a real pool copied from mainnet. It returns 4,014.25 USDC — a profit of 179.46. The next round sells into the pool this sale just moved." |
| 1:40–2:15 | README gallery: the sweep summary, then the round rows at T1 and T2 | "We sweep five gaps, at 16, 18, 20, 25 and 30%, at two sizes. The 100-TSLAx loan clears every gap profitably until 30%: there, round four loses 334 dollars, a rational liquidator stops, and 9,817.07 USDC is stranded — left in an unhealthy loan no liquidator can clear at a profit. But take the same loan at the size of all the TSLAx deposited in the reserve, and it breaks at the very first gap we test. At 16%, round one already loses 15,230.73 USDC, and the whole 1.14 million dollar loan is stranded. The collateral behind it is still worth 1.74 million at the oracle price, so it is not a loss on the books; the lender carries it until the price recovers or liquidity returns. Size is what decides this, not the gap. Each row links to its transaction log." |
| 2:15–2:40 | Terminal: `npm run verify`, the claims table turning to pass; open one log file | "You don't have to trust the video. npm run verify re-derives every number from the recorded rounds and checks every transaction log. It runs offline, with no key, and writes this table." |
| 2:40–3:00 | README Limits section | "The limits: one local validator, so no MEV and no competing liquidators. On-chain pools only, no off-chain RFQ. A synthetic position, not real borrowers. And the fork copies mainnet on first read, so a rerun on another day starts from a different market. Data by Coingecko API." |

If the oracle override did not work and the fallback (Kamino health overrides) was used, the 0:20–1:05 segment says that instead, in the same words the README uses.
