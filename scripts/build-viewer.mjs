#!/usr/bin/env node
// npm run viewer [-- --out site]
//
// Builds the report viewer: a static page (site/index.html) generated from the recorded runs
// in results/, plus a copy of every transaction log the page links to (site/logs/). Numbers
// come from the same code as npm run verify (scripts/lib/metrics.mjs, scripts/lib/claims.mjs),
// and the claim statuses are computed fresh. The page needs no server and no JavaScript;
// a little script adds hover details to the chart.
//
// Fails if any transaction the page cites has no log file.

import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collateralValueAfterPrefix, computeMetrics, formatAtomic, isComplete, roundProfit } from './lib/metrics.mjs';
import { CLAIM_IDS, evaluate, loadRuns, makeLogReader, saleTxs } from './lib/claims.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPO = 'https://github.com/tantasui/undertow';
const SERIES = ['var(--series-1)', 'var(--series-2)'];
// Sponsor attribution. The hackathon requires it on every screen that shows data, so it sits
// in each section that carries figures, not only in the footer.
const DATA_BY = '<p class="databy">Data by <a href="https://www.coingecko.com/en/api">Coingecko API</a></p>';

const args = { out: 'site' };
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === '--out') args.out = process.argv[++i];
  else throw new Error(`unknown argument ${process.argv[i]}`);
}

// ---- formatting -------------------------------------------------------------------------

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// Atomic integer amount -> fixed decimals, rounded half away from zero, with thousands commas.
function fixed(atomic, decimals, places) {
  let v = typeof atomic === 'bigint' ? atomic : BigInt(atomic);
  const neg = v < 0n;
  if (neg) v = -v;
  const unit = 10n ** BigInt(decimals - places);
  v = (v + unit / 2n) / unit;
  const base = 10n ** BigInt(places);
  const int = (v / base).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const frac = places ? '.' + (v % base).toString().padStart(places, '0') : '';
  return `${neg && v !== 0n ? '−' : ''}${int}${frac}`;
}
const usd = (atomic) => {
  const s = fixed(atomic, 6, 2);
  return s.startsWith('−') ? `−$${s.slice(1)}` : `$${s}`;
};
const exactUsdc = (atomic) => `${formatAtomic(atomic, 6)} USDC`;
const usdFloat = (n) => (typeof n === 'number' ? '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : 'not recorded');
const price = (n) => '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pct = (n, places = 0) => `${n.toFixed(places)}%`;
const tslax = (atomic, dec) => fixed(atomic, dec, 2).replace(/\.00$/, '');
const shortSig = (sig) => `${sig.slice(0, 4)}…${sig.slice(-4)}`;

// Inline markdown used in README bullets: **bold**, `code`, [text](link).
function inlineMd(md) {
  return esc(md)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, text, href) => {
      const url = /^https?:/.test(href) ? href : `${REPO}/blob/main/${href.replace(/^\.?\//, '')}`;
      return `<a href="${url}">${text}</a>`;
    });
}

// ---- evidence links ---------------------------------------------------------------------

const cited = new Set();
function tx(sig, text) {
  if (typeof sig !== 'string' || !/^[A-Za-z0-9]+$/.test(sig)) throw new Error(`not a signature: ${JSON.stringify(sig)}`);
  cited.add(sig);
  return `<a class="tx" href="logs/${sig}.log" title="Transaction log ${sig}">${esc(text ?? shortSig(sig))}</a>`;
}
const txList = (sigs, noun) =>
  sigs.length === 1 ? tx(sigs[0], noun) : sigs.map((s, i) => tx(s, `${noun} ${i + 1}`)).join(' ');

const ICON = {
  good: '<svg class="icon good" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7" /></svg>',
  bad: '<svg class="icon bad" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" /></svg>',
  none: '<svg class="icon none" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 8h8" /></svg>',
};

// ---- sources ----------------------------------------------------------------------------

const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
const headline = readme.split('\n')[0].trim();
const section = (title) => {
  const m = readme.match(new RegExp(`^## ${title}\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, 'm'));
  if (!m) throw new Error(`README has no "## ${title}" section`);
  return m[1];
};
const limits = section('Limits').split('\n').filter((l) => l.startsWith('- ')).map((l) => l.slice(2));
const steps = section('How a run works').split('\n').filter((l) => /^\d+\. /.test(l)).map((l) => l.replace(/^\d+\. /, ''));

const claimsMd = readFileSync(join(ROOT, 'docs/CLAIMS.md'), 'utf8');
const claimText = Object.fromEntries(
  claimsMd
    .split('\n')
    .map((l) => l.match(/^\|\s*\(([a-z])\)\s*([^|]+)\|([^|]+)\|/))
    .filter(Boolean)
    .map(([, id, text, mark]) => [id, { text: text.trim(), mark: mark.trim() }]),
);

const runs = loadRuns(ROOT, 'results');
if (!runs.length) throw new Error('no results in results/: run npm run sweep first');
const claims = evaluate(runs, makeLogReader(ROOT, 'logs'), CLAIM_IDS);

// ---- view model -------------------------------------------------------------------------

const views = runs
  .map(({ file, data: run }) => {
    const dec = run.collateralDecimals;
    const shocks = [...run.shocks].sort((a, b) => a.shockPct - b.shockPct);
    const sizes = [...new Set(shocks.map((s) => s.collateralAtomic).filter(Boolean))];
    const metrics = computeMetrics(run);
    const outcome = new Map(metrics.outcomes.map((o) => [o.shockPct, o]));
    return {
      file,
      run,
      dec,
      collateral: sizes.length === 1 ? BigInt(sizes[0]) : null,
      metrics,
      shocks: shocks.map((s) => {
        const o = outcome.get(s.shockPct) ?? null;
        const debt = s.start ? BigInt(s.start.debtUsdcAtomic) : null;
        return {
          s,
          o,
          debt,
          share: o && debt > 0n ? Number(o.strandedDebt) / Number(debt) : null,
          behind: o && o.strandedDebt > 0n ? collateralValueAfterPrefix(s, o) : null,
          firstLoss: o ? o.rounds.findIndex((r) => !r.profitable) : -1,
        };
      }),
    };
  })
  .sort((a, b) => (a.collateral !== null && b.collateral !== null ? (a.collateral < b.collateral ? -1 : 1) : 0));

// A run named by its collateral size; the reserve-sized one also says where the size came from.
for (const v of views) {
  const precise = v.collateral !== null ? fixed(v.collateral, v.dec, 2) : null;
  v.name = precise ? `${precise.replace(/\.00$/, '')} TSLAx` : v.run.label;
  v.note = /reserve/i.test(v.run.label ?? '') ? 'all the TSLAx deposited in Kamino’s reserve on mainnet' : null;
}

const gaps = [...new Set(views.flatMap((v) => v.shocks.map((x) => x.s.shockPct)))].sort((a, b) => a - b);
const anchor = (vi, gap) => `run${vi}-gap${gap}`;

// ---- chart: share of debt stranded, by gap ----------------------------------------------

function chart() {
  const W = 640, H = 310, m = { l: 64, r: 12, t: 28, b: 72 };
  const pw = W - m.l - m.r, ph = H - m.t - m.b;
  const band = pw / gaps.length;
  const bw = Math.min(24, (band - 24) / views.length);
  const y = (share) => m.t + ph * (1 - share);
  const out = [];
  for (const t of [0, 0.25, 0.5, 0.75, 1]) {
    out.push(`<line class="${t === 0 ? 'base' : 'grid'}" x1="${m.l}" x2="${W - m.r}" y1="${y(t)}" y2="${y(t)}" />`);
    out.push(`<text class="tick" x="${m.l - 8}" y="${y(t) + 4}" text-anchor="end">${t * 100}%</text>`);
  }
  const labelled = new Set();
  gaps.forEach((gap, gi) => {
    const cx = m.l + band * gi + band / 2;
    const x0 = cx - (views.length * bw + (views.length - 1) * 2) / 2;
    out.push(`<text class="tick" x="${cx}" y="${H - m.b + 20}" text-anchor="middle">${gap}%</text>`);
    const marks = [];
    views.forEach((v, vi) => {
      const x = v.shocks.find((z) => z.s.shockPct === gap);
      const bx = x0 + vi * (bw + 2);
      if (!x) return;
      const { o, share, debt, behind } = x;
      const h = share ? Math.max(ph * share, 2) : 0;
      let bar = '';
      let label = '';
      if (h > 0) {
        const r = Math.min(4, bw / 2, h);
        const top = y(0) - h;
        bar = `<path fill="${SERIES[vi]}" d="M${bx},${y(0)}V${top + r}Q${bx},${top} ${bx + r},${top}H${bx + bw - r}Q${bx + bw},${top} ${bx + bw},${top + r}V${y(0)}Z" />`;
        if (!labelled.has(vi)) {
          labelled.add(vi);
          label = `<text class="val" x="${bx + bw / 2}" y="${top - 6}" text-anchor="middle">${pct(share * 100)}</text>`;
        }
      }
      const tip = !o
        ? [`${v.name}, ${gap}% gap`, `Not part of the results: stopped early (${x.s.stopReason})`]
        : [
            `${v.name}, ${gap}% gap`,
            o.strandedDebt > 0n ? `Stranded debt ${usd(o.strandedDebt)} of ${usd(debt)} (${pct(share * 100, 1)})` : 'No stranded debt',
            o.strandedDebt > 0n ? `Collateral behind it at the oracle price: ${usdFloat(behind)}` : `Debt left after profitable rounds ${usd(o.debtAfterPrefix)}, loan healthy again`,
          ];
      out.push(
        `<a href="#${anchor(vi, gap)}" class="hit" data-tip="${esc(tip.join('\n'))}" aria-label="${esc(tip.join('. '))}"><rect x="${bx - 1}" y="${m.t}" width="${bw + 2}" height="${ph}" />${bar}</a>${label}`,
      );
      if (v.metrics.t1ShockPct === gap || v.metrics.t2ShockPct === gap) {
        const which = [v.metrics.t1ShockPct === gap && 'T1', v.metrics.t2ShockPct === gap && 'T2'].filter(Boolean).join(' ');
        marks.push([vi, which]);
      }
    });
    marks.forEach(([vi, which], k) => {
      const ty = H - m.b + 42 + k * 22;
      out.push(`<circle cx="${cx - 18}" cy="${ty - 4}" r="4" fill="${SERIES[vi]}" />`);
      out.push(`<text class="mark" x="${cx - 10}" y="${ty}">${which}</text>`);
    });
  });
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-labelledby="chart-title chart-desc">${out.join('')}</svg>`;
}

function chartTable() {
  const rows = gaps.map((gap) => {
    const cells = views.map((v) => {
      const x = v.shocks.find((z) => z.s.shockPct === gap);
      if (!x) return '<td>not run</td><td></td>';
      if (!x.o) return `<td colspan="2">stopped early (${esc(x.s.stopReason)})</td>`;
      return `<td class="num">${x.o.strandedDebt > 0n ? usd(x.o.strandedDebt) : '$0.00'}</td><td class="num">${pct(x.share * 100, 1)}</td>`;
    });
    return `<tr><th scope="row"><a href="#${anchor(0, gap)}">${gap}%</a></th>${cells.join('')}</tr>`;
  });
  return `<table><thead><tr><th rowspan="2" scope="col">Gap</th>${views.map((v) => `<th colspan="2" scope="colgroup">${esc(v.name)}</th>`).join('')}</tr><tr>${views.map(() => '<th scope="col" class="num">Stranded debt</th><th scope="col" class="num">Share of the loan</th>').join('')}</tr></thead><tbody>${rows.join('')}</tbody></table>`;
}

// ---- sections ---------------------------------------------------------------------------

function thresholds() {
  return views
    .map((v, vi) => {
      const { t1ShockPct: t1, t2ShockPct: t2 } = v.metrics;
      const at = v.shocks.find((x) => x.s.shockPct === t2);
      const stranded = at
        ? `<p class="detail">${
            at.o.strandedDebt === at.debt
              ? `At ${t2}%, no round paid, so all <a href="#${anchor(vi, t2)}">${usd(at.o.strandedDebt)}</a> of the loan is stranded`
              : `At ${t2}%, <a href="#${anchor(vi, t2)}">${usd(at.o.strandedDebt)}</a> of the ${usd(at.debt)} loan is stranded (${pct(at.share * 100)})`
          }, with ${usdFloat(at.behind)} of collateral behind it at the oracle price.</p>`
        : `<p class="detail">No debt stranded at any tested gap.</p>`;
      const stat = (label, value, gap) =>
        `<div class="stat"><dt>${label}</dt><dd>${value === null ? 'not reached' : `<a href="#${anchor(vi, gap)}">${value}% gap</a>`}</dd></div>`;
      return `<article class="run">
  <h3><span class="key" style="background:${SERIES[vi]}"></span>${esc(v.name)}</h3>
  ${v.note ? `<p class="sub">${esc(v.note)}</p>` : ''}
  <dl>${stat('Rounds lose money (T1)', t1, t1)}${stat('Debt stranded (T2)', t2, t2)}</dl>
  ${stranded}
</article>`;
    })
    .join('\n');
}

function roundRows(v, x) {
  const { s, o } = x;
  return s.rounds
    .map((r, i) => {
      const p = roundProfit(r, 'round');
      const unsold = BigInt(r.collateralUnsoldAtomic ?? '0');
      const result =
        p >= 0n
          ? `${ICON.good}<span>Profitable</span>`
          : `${ICON.bad}<span>Loss${o && i === x.firstLoss ? ': liquidators stop here' : ''}</span>`;
      const ran = unsold > 0n ? `<div class="note">Pool ran out of liquidity with ${fixed(unsold, v.dec, 2)} TSLAx unsold, counted as worth $0. ${tx(r.saleFailedTx, 'failed swap')}</div>` : '';
      return `<tr>
  <td class="num">${i + 1}</td>
  <td class="num" title="${esc(exactUsdc(r.repaidUsdcAtomic))}">${usd(r.repaidUsdcAtomic)}</td>
  <td class="num">${fixed(r.collateralSeizedAtomic, v.dec, 2)}</td>
  <td class="num" title="${esc(exactUsdc(r.usdcFromSaleAtomic))}">${usd(r.usdcFromSaleAtomic)}</td>
  <td class="num ${p < 0n ? 'neg' : ''}" title="${esc(exactUsdc(p))}">${usd(p)}</td>
  <td class="result">${result}${ran}</td>
  <td class="ev">${tx(r.liquidateTx, 'liquidation')} ${txList(saleTxs(r), 'sale')}</td>
</tr>`;
    })
    .join('');
}

function gapDetails(v, vi) {
  return v.shocks
    .map((x) => {
      const { s, o, debt } = x;
      const or = s.oracle;
      const pa = s.poolAlignment;
      const pos = s.position;
      const summary = !o
        ? `stopped early (${esc(s.stopReason)}): not part of the results`
        : o.strandedDebt > 0n
          ? `${ICON.bad}<span>${usd(o.strandedDebt)} stranded</span>`
          : `${ICON.good}<span>no stranded debt</span>`;
      const setup = [];
      if (pos) setup.push(`<li>Opened the loan: ${tslax(pos.collateralAtomic, v.dec)} TSLAx deposited, ${usd(pos.debtUsdcAtomic)} borrowed, LTV ${pos.ltvPctAfterBorrow.toFixed(2)}% (max ${pos.maxLtvPct}%). ${txList(pos.txs, 'tx')}</li>`);
      if (s.lenderDeposit) setup.push(`<li>The USDC reserve could not lend that much, so a lender deposited ${usd(s.lenderDeposit.usdcAtomic)} first. ${tx(s.lenderDeposit.tx, 'deposit')}</li>`);
      if (or) setup.push(`<li>Oracle price written: ${price(or.priceBefore)} → ${price(or.priceWritten)}. The reserve read ${price(or.priceReadByReserve)}. ${tx(or.refreshTx, 'refresh')}</li>`);
      if (pa) setup.push(`<li>Arbitrage moved the pool from ${price(pa.priceBeforeUsd)} to ${price(pa.priceAfterUsd)} by selling ${fixed(pa.tslaxSoldAtomic ?? '0', v.dec, 2)} TSLAx. ${pa.txs?.length ? txList(pa.txs, 'swap') : ''}</li>`);
      if (s.start) setup.push(`<li>At the new price the loan is at ${s.start.ltvPct.toFixed(2)}% LTV with ${usd(debt)} of debt: ${s.start.healthy ? 'still healthy, nothing to liquidate' : 'liquidatable'}.</li>`);
      const rounds = s.rounds?.length
        ? `<div class="scroll"><table class="rounds"><thead><tr><th scope="col" class="num">Round</th><th scope="col" class="num">Repaid</th><th scope="col" class="num">TSLAx seized</th><th scope="col" class="num">Sold for</th><th scope="col" class="num">Liquidator profit</th><th scope="col">Result</th><th scope="col">Evidence</th></tr></thead><tbody>${roundRows(v, x)}</tbody></table></div>`
        : '<p class="sub">No liquidation round ran.</p>';
      const end = o
        ? `<p class="end">After the profitable rounds: ${usd(o.debtAfterPrefix)} of debt left, loan ${o.healthyAfterPrefix ? 'healthy again' : 'still unhealthy'}.${o.strandedDebt > 0n ? ` That debt is stranded; ${usdFloat(x.behind)} of collateral backs it at the oracle price.` : ''}</p>`
        : '';
      const open = v.metrics.t2ShockPct === s.shockPct ? ' open' : '';
      return `<details id="${anchor(vi, s.shockPct)}"${open}>
<summary><span class="gap">${s.shockPct}% gap</span><span class="rounds-n">${s.rounds?.length ?? 0} round${s.rounds?.length === 1 ? '' : 's'}</span><span class="outcome">${summary}</span></summary>
<ol class="setup">${setup.join('')}</ol>
${rounds}
${end}
</details>`;
    })
    .join('\n');
}

function runSections() {
  return views
    .map(
      (v, vi) => `<section class="runlog" aria-labelledby="run${vi}">
<h3 id="run${vi}"><span class="key" style="background:${SERIES[vi]}"></span>${esc(v.name)}${v.note ? ` <span class="sub">(${esc(v.note)})</span>` : ''}</h3>
<p class="sub">From <a href="${REPO}/blob/main/${esc(v.file)}"><code>${esc(v.file)}</code></a>, fork slot ${esc(v.run.forkSlot ?? 'not recorded')}.</p>
${gapDetails(v, vi)}
</section>`,
    )
    .join('\n');
}

function claimsTable() {
  const rows = CLAIM_IDS.map((id) => {
    const c = claims[id];
    const icon = c.status === 'pass' ? ICON.good : c.status === 'fail' ? ICON.bad : ICON.none;
    const details = c.detail.split(' | ').map((d) => `<li>${esc(d)}</li>`).join('');
    return `<tr>
  <th scope="row">(${id})</th>
  <td><p>${esc(claimText[id]?.text ?? '')}</p><details class="mark"><summary>Pass mark and result</summary><p>${esc(claimText[id]?.mark ?? '')}</p><ul>${details}</ul></details></td>
  <td class="status">${icon}<span>${esc(c.status)}</span></td>
</tr>`;
  });
  return `<div class="scroll"><table class="claims"><thead><tr><th scope="col">Claim</th><th scope="col"></th><th scope="col">Status</th></tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
}

// ---- page -------------------------------------------------------------------------------

// ---- Coingecko market data (results/pools.json, written by npm run pools) ---------------

const poolsPath = join(ROOT, 'results', 'pools.json');
const market = existsSync(poolsPath) ? JSON.parse(readFileSync(poolsPath, 'utf8')) : null;
const dollars = (n) => '$' + Math.round(n).toLocaleString('en-US');
const signedPct = (n) => `${n < 0 ? '−' : '+'}${Math.abs(n).toFixed(2)}%`;
const day = (iso, opts) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', ...opts });
const poolLink = (p, text) => `<a href="https://www.geckoterminal.com/solana/pools/${esc(p.address)}">${text}</a>`;

function poolsTable() {
  const usdcPools = market.pools.filter((p) => /\bUSDC\b/.test(p.name));
  const rows = usdcPools.map((p) => {
    const share = p.liquidityUsd / market.usdcPairedLiquidityUsd;
    const used = p.address === market.poolUsedByRuns;
    return `<tr${used ? ' class="used"' : ''}>
  <td>${poolLink(p, esc(p.name))} <span class="sub">${esc(p.dex)}</span>${used ? ' <strong class="tag">used by the runs</strong>' : ''}</td>
  <td class="num">${dollars(p.liquidityUsd)}</td>
  <td><div class="share"><span class="meter"><span style="width:${(share * 100).toFixed(1)}%"></span></span><span class="num">${pct(share * 100, 1)}</span></div></td>
</tr>`;
  });
  return `<div class="scroll"><table class="pools"><thead><tr><th scope="col">Pool quoted in USDC</th><th scope="col" class="num">Liquidity</th><th scope="col">Share of USDC liquidity</th></tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
}

// Two sizes: a wide chart, and a compact one for phones with fewer ticks and a shorter label.
function weekendChart(w, compact = false) {
  const W = compact ? 340 : 640, H = compact ? 200 : 190, m = compact ? { l: 18, r: 18, t: 40, b: 44 } : { l: 16, r: 16, t: 36, b: 44 };
  const step = compact ? 10 : 5, r = compact ? 4 : 5, lane = compact ? 10 : 13;
  const lo = -32, hi = Math.max(5, Math.ceil(Math.max(...w.moves.map((x) => x.movePct)) / 5) * 5);
  const x = (v) => m.l + ((v - lo) / (hi - lo)) * (W - m.l - m.r);
  const base = H - m.b;
  const minGap = Math.min(...gaps), maxGap = Math.max(...gaps);
  const out = [];
  // The band of gaps the sweep tests, and the smallest of them as a reference line.
  out.push(`<rect class="band" x="${x(-maxGap)}" y="${m.t - 24}" width="${x(-minGap) - x(-maxGap)}" height="${base - m.t + 24}" />`);
  out.push(`<text class="tick" x="${x(-maxGap) + 6}" y="${m.t - 10}">${compact ? 'Tested' : `Gaps the sweep tests (${minGap}–${maxGap}%)`}</text>`);
  out.push(`<line class="ref" x1="${x(-minGap)}" x2="${x(-minGap)}" y1="${m.t - 24}" y2="${base}" />`);
  out.push(`<line class="base" x1="${m.l}" x2="${W - m.r}" y1="${base}" y2="${base}" />`);
  for (let t = -30; t <= hi; t += step) {
    out.push(`<text class="tick" x="${x(t)}" y="${base + 18}" text-anchor="middle">${t === 0 ? '0%' : t < 0 ? `−${-t}%` : `+${t}%`}</text>`);
  }
  out.push(`<text class="tick" x="${compact ? W / 2 : W / 2 + 40}" y="${base + 38}" text-anchor="middle">Friday close to Monday close</text>`);
  // Stack dots that would overlap into lanes.
  const lanes = [];
  const worst = w.moves.reduce((a, b) => (b.movePct < a.movePct ? b : a));
  for (const mv of [...w.moves].sort((a, b) => a.movePct - b.movePct)) {
    const cx = x(mv.movePct);
    let ln = lanes.findIndex((last) => cx - last >= 2 * r + 3);
    if (ln < 0) ln = lanes.length;
    lanes[ln] = cx;
    const cy = base - r - 4 - ln * lane;
    const tip = [
      `${day(mv.friday, { weekday: 'short', month: 'short', day: 'numeric' })} → ${day(mv.monday, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })}`,
      `${price(mv.fridayClose)} → ${price(mv.mondayClose)}`,
      `${signedPct(mv.movePct)}`,
    ];
    out.push(`<g class="hit" tabindex="0" data-tip="${esc(tip.join('\n'))}" aria-label="${esc(tip.join(', '))}"><circle class="halo" cx="${cx}" cy="${cy}" r="${r + 4}" /><circle class="dot" cx="${cx}" cy="${cy}" r="${r}" /></g>`);
    if (mv === worst) {
      out.push(`<text class="val" x="${cx}" y="${cy - r - 7}" text-anchor="middle">${signedPct(mv.movePct)}</text>`);
    }
  }
  return `<svg class="${compact ? 'compact' : 'full'}" viewBox="0 0 ${W} ${H}" role="img" aria-labelledby="weekend-title weekend-desc">${out.join('')}</svg>`;
}

function weekendTable(w) {
  const rows = [...w.moves]
    .sort((a, b) => a.movePct - b.movePct)
    .map((mv) => `<tr><td>${day(mv.friday, { month: 'short', day: 'numeric' })} → ${day(mv.monday, { month: 'short', day: 'numeric', year: 'numeric' })}</td><td class="num">${price(mv.fridayClose)}</td><td class="num">${price(mv.mondayClose)}</td><td class="num">${signedPct(mv.movePct)}</td></tr>`);
  return `<table><thead><tr><th scope="col">Weekend</th><th scope="col" class="num">Friday close</th><th scope="col" class="num">Monday close</th><th scope="col" class="num">Move</th></tr></thead><tbody>${rows.join('')}</tbody></table>`;
}

function marketSection() {
  if (!market) return '';
  const used = market.pools.find((p) => p.address === market.poolUsedByRuns);
  const usdcCount = market.pools.filter((p) => /\bUSDC\b/.test(p.name)).length;
  const w = market.weekend;
  const minGap = Math.min(...gaps);
  const reached = w.moves.filter((mv) => mv.movePct <= -minGap).length;
  const poolAnswer = used
    ? `${market.poolUsedRankByLiquidity === 1 ? 'Yes.' : 'Not the deepest.'} Coingecko lists ${market.pools.length} TSLAx pools on Solana. Of these, ${usdcCount} are quoted in USDC, holding ${dollars(market.usdcPairedLiquidityUsd)} between them; only those can repay a USDC loan directly. The pool the runs sell through ranks ${market.poolUsedRankByLiquidity} of ${market.pools.length} by liquidity, with ${dollars(used.liquidityUsd)}: ${pct((used.liquidityUsd / market.usdcPairedLiquidityUsd) * 100, 1)} of the USDC-quoted liquidity. A liquidator who split each sale across the other USDC pools would do somewhat better than these runs.`
    : `The pool the runs sell through is not in Coingecko's list of TSLAx pools.`;
  return `<section aria-labelledby="market">
  <h2 id="market">Checked against market data</h2>
  <p>Two questions decide whether the thresholds above mean anything: did the runs sell into the pool a real liquidator would use, and how do the tested gaps compare with real weekends? Both are answered from Coingecko’s on-chain data.</p>

  <h3 class="q">Is this the pool a liquidator would use?</h3>
  <p>${poolAnswer}</p>
  ${poolsTable()}
  ${DATA_BY}

  <figure>
    <figcaption>
      <h3 id="weekend-title">How big do weekend gaps get?</h3>
      <p class="sub" id="weekend-desc">Friday close to Monday close on the same pool, every weekend in ${w.poolHistoryDays} days of history. ${w.fell} of ${w.weekends} weekends fell; the worst was ${signedPct(w.worstMovePct)} (${day(w.worstWeekend.friday, { month: 'short', day: 'numeric' })} to ${day(w.worstWeekend.monday, { month: 'short', day: 'numeric', year: 'numeric' })}). ${reached === 0 ? `None fell ${minGap}% or more, so every gap the sweep tests is larger than any weekend on record here: the thresholds are a stress test, not a forecast.` : `${reached} fell ${minGap}% or more.`}</p>
    </figcaption>
    <div class="chart weekend">${weekendChart(w)}${weekendChart(w, true)}</div>
    <p class="chart-note">One dot per weekend. The token trades through the weekend, so this measures the tokenized price, not the stock, and already includes what the on-chain market priced in before Monday. It is a proxy.</p>
    <details class="table"><summary>Show as a table</summary><div class="scroll">${weekendTable(w)}</div></details>
    ${DATA_BY}
  </figure>
  <p class="sub">From <a href="${REPO}/blob/main/results/pools.json"><code>results/pools.json</code></a>, written by <code>npm run pools</code> on ${day(market.generatedAt.slice(0, 10), { month: 'short', day: 'numeric', year: 'numeric' })}. The Coingecko responses are saved in <code>data/coingecko/</code>, so it reruns without a key.</p>
</section>`;
}

const CSS = `
:root {
  color-scheme: light;
  --page: #f9f9f9; --surface: #ffffff; --ink: #191919; --ink-2: #666666;
  --grid: #e7e7e7; --axis: #c2c2c2; --border: rgba(11,11,11,0.10);
  --series-1: #257de0; --series-2: #f47230; --good: #0aac23; --bad: #dc3c3d;
  --link: #1757ac;
}
@media (prefers-color-scheme: dark) {
  :root {
    color-scheme: dark;
    --page: #0b0b0b; --surface: #191919; --ink: #efefef; --ink-2: #9c9c9c;
    --grid: #303030; --axis: #474747; --border: rgba(255,255,255,0.10);
    --series-1: #338ced; --series-2: #e76624; --good: #0aac23; --bad: #dc3c3d;
    --link: #84b9f3;
  }
}
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body { margin: 0; background: var(--page); color: var(--ink); font: 16px/1.55 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 960px; margin: 0 auto; padding: 32px 20px 64px; }
a { color: var(--link); text-underline-offset: 2px; }
a:focus-visible, summary:focus-visible { outline: 2px solid var(--link); outline-offset: 2px; border-radius: 2px; }
code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.875em; }
h1 { font-size: clamp(1.5rem, 3.4vw, 2.1rem); line-height: 1.25; margin: 8px 0 16px; font-weight: 650; max-width: 32em; text-wrap: balance; }
h2 { font-size: 1.25rem; margin: 48px 0 8px; }
h3 { font-size: 1.05rem; margin: 0 0 4px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
p { margin: 0 0 12px; max-width: 46em; }
.brand { font-weight: 650; letter-spacing: 0.01em; color: var(--ink-2); margin: 0; }
.lede { color: var(--ink-2); }
.sub { color: var(--ink-2); font-size: 0.9rem; font-weight: 400; }
.verify { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 12px 16px; display: inline-block; }
.verify code { font-size: 0.95em; }
.runs { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 16px; margin-top: 24px; }
.run { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 18px 20px; }
.run dl { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin: 14px 0; }
.run .stat { display: flex; flex-direction: column; }
.run .stat dd { margin-top: auto; }
.run dt { color: var(--ink-2); font-size: 0.85rem; }
.run dd { margin: 0; font-size: 1.6rem; font-weight: 650; }
.run dd a { color: inherit; text-decoration-color: var(--axis); }
.run .detail { font-size: 0.92rem; margin: 0; }
.key { width: 10px; height: 10px; border-radius: 50%; display: inline-block; flex: none; }
figure { margin: 16px 0 0; background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 18px 20px; }
figcaption h3 { display: block; }
.legend { display: flex; gap: 16px; flex-wrap: wrap; list-style: none; padding: 0; margin: 8px 0 0; color: var(--ink-2); font-size: 0.9rem; }
.legend li { display: flex; align-items: center; gap: 6px; }
.chart { position: relative; }
.chart svg { display: block; width: 100%; height: auto; }
svg .grid { stroke: var(--grid); stroke-width: 1; }
svg .base { stroke: var(--axis); stroke-width: 1; }
svg text { fill: var(--ink-2); font: 12px system-ui, -apple-system, "Segoe UI", sans-serif; font-variant-numeric: tabular-nums; }
svg text.val { fill: var(--ink); font-weight: 600; }
svg text.mark { fill: var(--ink); font-weight: 600; }
svg .hit rect { fill: transparent; }
svg .hit:focus-visible rect, svg .hit:hover rect { fill: var(--grid); fill-opacity: 0.35; }
svg .hit:focus { outline: none; }
.tip { position: absolute; pointer-events: none; background: var(--surface); color: var(--ink); border: 1px solid var(--border); box-shadow: 0 4px 16px rgba(0,0,0,0.12); border-radius: 6px; padding: 8px 10px; font-size: 0.85rem; white-space: pre-line; max-width: 300px; z-index: 2; }
.tip b { font-weight: 600; }
.chart-note { color: var(--ink-2); font-size: 0.85rem; margin: 8px 0 0; }
h3.q { margin-top: 24px; }
table.pools { margin-top: 4px; }
table.pools tr.used td { background: var(--surface); }
.tag { font-size: 0.75rem; font-weight: 600; border: 1px solid var(--axis); border-radius: 4px; padding: 1px 6px; margin-left: 4px; white-space: nowrap; }
.share { display: grid; grid-template-columns: 1fr 3.5em; align-items: center; gap: 10px; min-width: 200px; }
.meter { flex: 1; height: 8px; border-radius: 4px; background: var(--grid); overflow: hidden; display: block; }
.meter > span { display: block; height: 100%; border-radius: 4px; background: var(--axis); }
tr.used .meter > span { background: var(--series-1); }
svg .band { fill: var(--grid); fill-opacity: 0.55; }
svg .ref { stroke: var(--ink-2); stroke-width: 1.5; stroke-dasharray: 6 4; }
svg .dot { fill: var(--series-1); stroke: var(--surface); stroke-width: 2; }
svg .halo { fill: transparent; }
svg .hit:hover .halo, svg .hit:focus-visible .halo { fill: var(--grid); }
.weekend svg.compact { display: none; max-width: 420px; margin: 0 auto; }
.databy { color: var(--ink-2); font-size: 0.8rem; margin: 20px 0 0; }
.databy a { color: inherit; }
figure .databy { margin: 10px 0 0; }
footer .databy { margin: 8px 0 0; }
.scroll { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; font-size: 0.9rem; }
th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--grid); vertical-align: top; }
thead th { color: var(--ink-2); font-weight: 500; font-size: 0.82rem; border-bottom-color: var(--axis); }
.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
td.neg { color: var(--ink); font-weight: 600; }
.icon { width: 16px; height: 16px; flex: none; fill: none; stroke-width: 2.2; stroke-linecap: round; stroke-linejoin: round; vertical-align: -3px; }
.icon.good { stroke: var(--good); } .icon.bad { stroke: var(--bad); } .icon.none { stroke: var(--ink-2); }
.result, .status { white-space: nowrap; }
.result > span, .status > span, .outcome > span { margin-left: 4px; }
.result .note { white-space: normal; color: var(--ink-2); font-size: 0.82rem; margin-top: 4px; min-width: 220px; }
.ev { min-width: 150px; }
.ev .tx, .setup .tx, .note .tx { margin-right: 6px; white-space: nowrap; }
details.table { margin-top: 12px; }
details.table > summary, details.mark > summary { cursor: pointer; color: var(--link); font-size: 0.9rem; }
details.table table { margin-top: 8px; }
.runlog { margin-top: 28px; }
.runlog > details { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; margin-top: 8px; }
.runlog > details > summary { cursor: pointer; padding: 12px 16px; display: flex; gap: 16px; align-items: center; flex-wrap: wrap; list-style-position: outside; }
.runlog > details > summary::-webkit-details-marker { color: var(--ink-2); }
.runlog .gap { font-weight: 650; min-width: 5.5em; }
.runlog .rounds-n { color: var(--ink-2); font-size: 0.9rem; min-width: 5.5em; }
.runlog > details > :not(summary) { margin-left: 16px; margin-right: 16px; }
.setup { padding-left: 20px; margin-top: 4px; font-size: 0.92rem; }
.setup li { margin-bottom: 4px; }
.end { font-size: 0.92rem; margin-top: 12px; margin-bottom: 16px; }
.claims th[scope=row] { white-space: nowrap; font-weight: 600; }
.claims td p { margin: 0; }
details.mark { margin-top: 4px; }
details.mark p, details.mark ul { color: var(--ink-2); font-size: 0.85rem; margin: 6px 0 0; }
details.mark ul { padding-left: 18px; }
ol.steps, ul.limits { padding-left: 22px; max-width: 46em; }
ol.steps li, ul.limits li { margin-bottom: 8px; }
footer { margin-top: 56px; padding-top: 16px; border-top: 1px solid var(--grid); color: var(--ink-2); font-size: 0.85rem; }
footer p { max-width: none; }
@media (max-width: 560px) { main { padding-top: 20px; } .run dd { font-size: 1.35rem; } svg text { font-size: 19px; } .weekend svg.full { display: none; } .weekend svg.compact { display: block; } .weekend svg.compact text { font-size: 12px; } .share { grid-template-columns: 1fr; min-width: 0; } .share .meter { display: none; } figure { padding: 16px 12px; } }
@media (prefers-reduced-motion: no-preference) { html { scroll-behavior: smooth; } }
`;

// Hover and keyboard focus on a bar shows its numbers next to it.
const JS = `
(() => {
  for (const box of document.querySelectorAll('.chart')) {
  const tip = document.createElement('div');
  tip.className = 'tip';
  tip.hidden = true;
  box.appendChild(tip);
  const show = (el) => {
    const [title, ...rest] = el.dataset.tip.split('\\n');
    tip.textContent = '';
    const b = document.createElement('b');
    b.textContent = title;
    tip.append(b, '\\n' + rest.join('\\n'));
    tip.hidden = false;
    const r = el.getBoundingClientRect(), c = box.getBoundingClientRect();
    let left = r.left - c.left + box.scrollLeft + r.width + 8;
    if (left + tip.offsetWidth > box.scrollLeft + c.width) left = r.left - c.left + box.scrollLeft - tip.offsetWidth - 8;
    tip.style.left = Math.max(0, left) + 'px';
    tip.style.top = Math.max(0, r.top - c.top + r.height / 3) + 'px';
  };
  const hide = () => { tip.hidden = true; };
  for (const el of box.querySelectorAll('.hit')) {
    el.addEventListener('mouseenter', () => show(el));
    el.addEventListener('mouseleave', hide);
    el.addEventListener('focus', () => show(el));
    el.addEventListener('blur', hide);
  }
  }
  // A link to a gap opens its details.
  const openTarget = () => {
    const el = location.hash && document.getElementById(decodeURIComponent(location.hash.slice(1)));
    if (el && el.tagName === 'DETAILS') el.open = true;
  };
  window.addEventListener('hashchange', openTarget);
  openTarget();
})();
`;

const passCount = CLAIM_IDS.filter((id) => claims[id].status === 'pass').length;
const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Undertow: where tokenized-stock collateral stops being recoverable</title>
<meta name="description" content="${esc(headline)}">
<style>${CSS}</style>
</head>
<body>
<main>
<header>
  <p class="brand">Undertow</p>
  <h1>${esc(headline)}</h1>
  <p class="lede">Undertow runs real Kamino liquidations on a fork of Solana mainnet. It opens a TSLAx loan at the maximum loan-to-value, writes a lower price into the oracle (a weekend gap that shows up at Monday open), liquidates the loan in rounds and sells the seized TSLAx through a real on-chain pool. Every number on this page links to the transaction log it came from.</p>
  <p class="verify">${passCount} of ${CLAIM_IDS.length} claims pass. Check them yourself, offline: <code>npm run verify</code></p>
  ${DATA_BY}
</header>

<section aria-labelledby="thresholds">
  <h2 id="thresholds">Where liquidation stops working</h2>
  <p><strong>T1</strong> is the smallest tested gap at which a liquidation round loses money for the liquidator. <strong>T2</strong> is the smallest tested gap at which debt is stranded: left in an unhealthy loan that no liquidator can clear at a profit. Stranded debt is not a loss on the lender’s books; it is debt the lender carries until the price recovers or liquidity returns.</p>
  <div class="runs">
${thresholds()}
  </div>

  <figure>
    <figcaption>
      <h3 id="chart-title">Share of the loan stranded, by price gap</h3>
      <p class="sub" id="chart-desc">Stranded debt as a share of the debt when the gap hit. Tested gaps: ${gaps.map((g) => `${g}%`).join(', ')}. A loan at the 55% max LTV becomes liquidatable only after a drop of about 15.4%.</p>
      <ul class="legend">${views.map((v, vi) => `<li><span class="key" style="background:${SERIES[vi]}"></span>${esc(v.name)}</li>`).join('')}</ul>
    </figcaption>
    <div class="chart">${chart()}</div>
    <p class="chart-note">No bar means no debt was stranded: profitable rounds cleared the loan or made it healthy again. Select a bar for its numbers and its rounds.</p>
    <details class="table"><summary>Show as a table</summary><div class="scroll">${chartTable()}</div></details>
    ${DATA_BY}
  </figure>
</section>

${marketSection()}

<section aria-labelledby="rounds">
  <h2 id="rounds">Every liquidation round</h2>
  <p>Each gap starts from mainnet state with a fresh loan. Rounds run until one loses money, the loan is healthy again, the debt is repaid or the collateral runs out. Liquidator profit is the USDC the sale returned minus the USDC repaid. Amounts are rounded to the cent; hover a number for the exact figure.</p>
${runSections()}
  ${DATA_BY}
</section>

<section aria-labelledby="claims">
  <h2 id="claims">Claims</h2>
  <p>Checked by <code>npm run verify</code> against the recorded runs and their transaction logs when this page was built. Definitions are in <a href="${REPO}/blob/main/docs/CLAIMS.md"><code>docs/CLAIMS.md</code></a>.</p>
${claimsTable()}
  ${DATA_BY}
</section>

<section aria-labelledby="method">
  <h2 id="method">How a run works</h2>
  <ol class="steps">${steps.map((s) => `<li>${inlineMd(s)}</li>`).join('')}</ol>
  <h2 id="limits">Limits</h2>
  <ul class="limits">${limits.map((s) => `<li>${inlineMd(s)}</li>`).join('')}</ul>
</section>

<footer>
  <p>Built for the Coingecko x Superteam Long Tail hackathon. Source and every log: <a href="${REPO}">${REPO.replace('https://', '')}</a>. Generated by <code>npm run viewer</code> from ${views.map((v) => `<code>${esc(v.file)}</code>`).join(' and ')}.</p>
  ${DATA_BY}
  <p>Programs: Kamino lending <code>${esc(runs[0].data.programs?.klend ?? '')}</code>, Raydium CLMM <code>${esc(runs[0].data.programs?.swap ?? '')}</code>. Market <code>${esc(runs[0].data.market ?? '')}</code>.</p>
</footer>
</main>
<script>${JS}</script>
</body>
</html>
`;

// ---- write ------------------------------------------------------------------------------

const out = resolve(ROOT, args.out);
const missing = [...cited].filter((sig) => !existsSync(join(ROOT, 'logs', `${sig}.log`)));
if (missing.length) throw new Error(`no log for ${missing.length} cited transaction(s): ${missing.slice(0, 3).join(', ')}`);
rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, 'logs'), { recursive: true });
for (const sig of cited) copyFileSync(join(ROOT, 'logs', `${sig}.log`), join(out, 'logs', `${sig}.log`));
writeFileSync(join(out, 'index.html'), html);
console.log(`wrote ${join(args.out, 'index.html')} and ${cited.size} transaction logs; claims: ${passCount}/${CLAIM_IDS.length} pass`);
