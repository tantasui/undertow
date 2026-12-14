# Demo script (3:00)

Five beats: the headline, one real liquidation, the sweep that finds the threshold, the market
data that makes it credible, and how a judge checks it themselves. Every number below comes from
`results/` with `npm run verify` showing **pass**, as of 2026-12-14 (7/7).

The live segments use the **100-TSLAx run at the 30% gap**: its round 1 is a single liquidation and
a single sale, so it reads cleanly on camera. If you re-run the sweep before recording, re-read the
numbers off the viewer rather than reusing these.

Before recording:

- Confirm the required length and format on the Superteam Earn listing.
- `npm run verify` shows pass for every claim you mention. Drop any claim that is not passing from
  the script; don't talk around it.
- **Check the viewer loads before you start.** GitHub Pages is blocked on at least one of our
  networks (all four Pages IPs refuse TCP, VPN suspected). Turn the VPN off and open
  <https://tantasui.github.io/undertow/>. If it still won't load, record against
  <https://raw.githack.com/Abdol164/undertow-viewer/main/index.html>, which serves the same page,
  or open `site/index.html` locally after `npm run viewer`. The page needs no server.
- Terminal font at 18 pt or larger. Viewer open in one tab, terminal beside it.
- The live run is a real run. If it fails on camera, keep the take or switch to the recorded logs
  and say "this is the recorded run".

| Time | Screen | Voice-over |
| --- | --- | --- |
| 0:00–0:18 | Viewer header: the headline sentence | "When US markets close on Friday, a tokenized-stock loan is frozen at Friday's price until Monday's open. We ran real Kamino liquidations on a fork of Solana mainnet to find out what happens at that open. A TSLAx loan the size of Kamino's whole TSLAx reserve can't be liquidated at a profit after a 16% gap. A hundred-TSLAx loan holds until 30%." |
| 0:18–0:50 | Terminal: fork start, position opened, oracle overwritten, refresh showing the new price | "Everything here is a real transaction on a local fork of mainnet, at slot 481,097,075. We open a TSLAx loan at Kamino's maximum loan-to-value — the reserve caps it at 55%, and the loan opens at 54.89%. Then we overwrite the oracle account the reserve reads: 349 dollars 27 becomes 244 dollars 49, a 30% gap. We refresh, and the reserve reads the new price back with its price checks still passing. Nothing here is simulated." |
| 0:50–1:25 | Terminal: the round, then the log line `Instruction: LiquidateObligationAndRedeemReserveCollateral` | "Now a liquidator moves in. This is Kamino's real liquidate-obligation-and-redeem-reserve-collateral instruction: it repays 3,834 USDC of the debt and seizes 16.47 TSLAx. We sell that collateral through the deepest TSLAx pool on Solana, copied from mainnet. It returns 4,014 USDC — the liquidator clears 179 dollars. That is a healthy liquidation. But the sale moved the pool, and the next round has to sell into the price this one just made." |
| 1:25–2:00 | Viewer: "Where liquidation stops working", the stranded-debt chart, then the T2 rows | "Repeat that across five gaps and two loan sizes, and the picture splits. The hundred-TSLAx loan absorbs every gap until 30% — there, round four loses 334 dollars, a rational liquidator walks away, and 9,817 USDC is stranded. Now take the same loan at the size of all the TSLAx actually deposited in the reserve. It breaks at the first gap we test. At 16%, round one already loses 15,230 USDC, and the entire 1.14 million dollar loan is stranded. Same asset, same gap, same oracle. Size is what decides it." |
| 2:00–2:30 | Viewer: "Checked against market data" — the pool table, then the weekend dot plot | "Two things make that worth believing. First, the pool. Coingecko lists 20 TSLAx pools on Solana, and the one these runs sell into is the deepest, holding 79% of all USDC-quoted liquidity. A liquidator could not do much better. Second, the gap. Across 183 days and 26 weekends, the worst Friday-to-Monday move this pool has ever seen was 10.07%. The reserve-sized loan strands at 16% — about one-point-six times the worst weekend that has actually happened." |
| 2:30–2:50 | Terminal: `npm run verify` writing the claims table; open one log file | "You don't have to trust any of this. One command re-derives every number from the recorded rounds and checks all 202 transaction logs. Seven of seven claims pass. It runs offline, with no API key and nothing installed. Every figure on the page links to the transaction it came from." |
| 2:50–3:00 | Viewer: Limits | "The limits are on the page. One validator, so no competing liquidators. One pool. A synthetic position, not a real borrower's. And every gap we test is larger than any real weekend in this pool's history: this is a stress test, not a forecast. Data by Coingecko API." |

Notes for the take:

- The turn at 1:25–2:00 is the whole submission. Slow down on "it breaks at the first gap we test"
  and let the 1.14 million figure sit before moving on.
- Say "stranded", never "bad debt" or "loss". Stranded debt is not a loss on the lender's books:
  the collateral behind that 1.14 million is still worth 1.74 million at the oracle price. If you
  have a spare second, say so — it is the detail that separates this from a scare number.
- 2:00–2:30 is the credibility beat. A judge's first objection is "you picked a thin pool and an
  unrealistic gap"; this answers both before it is asked.

If the oracle override did not work and the fallback (Kamino health overrides) was used, the
0:18–0:50 segment says that instead, in the same words the README uses.
