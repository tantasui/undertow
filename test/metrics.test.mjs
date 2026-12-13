// Tests use made-up numbers only (test/fixtures). They check the arithmetic and the verify
// command, not any real result.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, cpSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { computeMetrics, formatUsdc, txSucceeded } from '../scripts/lib/metrics.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(HERE, 'fixtures');
const synthetic = () => JSON.parse(readFileSync(join(FIXTURES, 'results/synthetic-run.json'), 'utf8'));

const round = (repaid, sold, debtAfter, healthyAfter) => ({
  repaidUsdcAtomic: String(repaid),
  usdcFromSaleAtomic: String(sold),
  debtAfterUsdcAtomic: String(debtAfter),
  healthyAfter,
});
const shock = (shockPct, rounds, start = { debtUsdcAtomic: '1000', healthy: false }) => ({ shockPct, start, rounds });

test('synthetic run: T1, T2 and stranded debt', () => {
  const m = computeMetrics(synthetic());
  assert.equal(m.t1ShockPct, 20);
  assert.equal(m.t2ShockPct, 20);
  assert.deepEqual(m.strandedDebtByShock, { 5: '0', 10: '0', 20: '750000000' });
});

test('debt left in an obligation that is healthy again is not stranded debt', () => {
  const m = computeMetrics({ shocks: [shock(5, [round(250, 260, 750, true)])] });
  assert.equal(m.strandedDebtByShock['5'], '0');
  assert.equal(m.t2ShockPct, null);
});

test('T2 can come before T1: collateral runs out while every round is profitable', () => {
  const m = computeMetrics({
    shocks: [shock(15, [round(250, 260, 750, false)]), shock(25, [round(250, 240, 750, false)])],
  });
  assert.equal(m.t2ShockPct, 15);
  assert.equal(m.t1ShockPct, 25);
});

test('rounds after the first unprofitable one do not reduce stranded debt', () => {
  const m = computeMetrics({
    shocks: [shock(30, [round(250, 260, 750, false), round(200, 150, 550, false), round(200, 250, 350, false)])],
  });
  assert.equal(m.strandedDebtByShock['30'], '750');
  assert.equal(m.t1ShockPct, 30);
});

test('a shock that leaves the position healthy has no rounds and no stranded debt', () => {
  const m = computeMetrics({ shocks: [shock(2, [], { debtUsdcAtomic: '1000', healthy: true })] });
  assert.deepEqual(m.strandedDebtByShock, { 2: '0' });
  assert.equal(m.t1ShockPct, null);
});

test('a shock stopped by a round limit or an error gives no T1, T2 or stranded debt', () => {
  const stopped = (reason) => ({ ...shock(16, [round(250, 260, 750, false)]), stopReason: reason });
  for (const reason of ['round-limit', 'error']) {
    const m = computeMetrics({ shocks: [stopped(reason), { ...shock(20, [round(250, 240, 750, false)]), stopReason: 'unprofitable' }] });
    assert.deepEqual(m.strandedDebtByShock, { 20: '1000' }, reason);
    assert.equal(m.t1ShockPct, 20, reason);
    assert.equal(m.t2ShockPct, 20, reason);
  }
});

test('amounts must be integer strings', () => {
  assert.throws(() => computeMetrics({ shocks: [shock(5, [{ ...round(1, 2, 0, true), repaidUsdcAtomic: 1.5 }])] }), /integer string/);
});

test('formatUsdc', () => {
  assert.equal(formatUsdc(1234567890n), '1,234.56789');
  assert.equal(formatUsdc(-7500000n), '-7.5');
  assert.equal(formatUsdc(0n), '0');
});

test('txSucceeded needs the program success line and no failure', () => {
  assert.equal(txSucceeded(['Program K invoke [1]', 'Program K success'], 'K'), true);
  assert.equal(txSucceeded(['Program K invoke [1]', 'Program S failed: custom program error: 0x1', 'Program K success'], 'K'), false);
  assert.equal(txSucceeded(null, 'K'), false);
});

function verify(resultsDir, logsDir) {
  const r = spawnSync(process.execPath, [join(HERE, '../scripts/verify.mjs'), '--check', '--results', resultsDir, '--logs', logsDir], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout + r.stderr };
}

test('verify passes every claim on the synthetic run', () => {
  const { code, out } = verify(join(FIXTURES, 'results'), join(FIXTURES, 'logs'));
  assert.equal(code, 0, out);
  assert.equal((out.match(/^\([a-g]\) pass/gm) ?? []).length, 7, out);
});

function withCopy(mutate) {
  const dir = mkdtempSync(join(tmpdir(), 'undertow-verify-'));
  try {
    cpSync(FIXTURES, dir, { recursive: true });
    mutate(dir);
    return verify(join(dir, 'results'), join(dir, 'logs'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('verify fails a hand-edited T1 and stranded debt', () => {
  const { code, out } = withCopy((dir) => {
    const run = synthetic();
    run.reported.t1ShockPct = 10;
    run.reported.strandedDebtUsdcAtomic['20'] = '1';
    writeFileSync(join(dir, 'results/synthetic-run.json'), JSON.stringify(run));
  });
  assert.equal(code, 1, out);
  assert.match(out, /^\(e\) fail .*reported T1 10, recomputed 20/m);
  assert.match(out, /^\(g\) fail .*shock 20%: reported 1, recomputed 750000000/m);
  assert.match(out, /^\(f\) pass/m);
});

test('verify fails the metrics when a transaction log is missing', () => {
  const { code, out } = withCopy((dir) => rmSync(join(dir, 'logs/SYN-sell-20-2.log')));
  assert.equal(code, 1, out);
  assert.match(out, /^\(e\) fail .*shock 20% round 2: sale log missing or failed/m);
  assert.match(out, /^\(d\) pass/m);
});

test('verify fails when the reserve did not read the written price', () => {
  const { code, out } = withCopy((dir) => {
    const run = synthetic();
    run.shocks[1].oracle.priceReadByReserve = 400;
    writeFileSync(join(dir, 'results/synthetic-run.json'), JSON.stringify(run));
  });
  assert.equal(code, 1, out);
  assert.match(out, /^\(b\) fail .*shock 10%: reserve read 400, oracle holds 360/m);
});

test('verify checks the position of every shock, not only the top-level one', () => {
  const { code, out } = withCopy((dir) => {
    const run = synthetic();
    run.shocks[0].position = { ...run.position, ltvPctAfterBorrow: 40 };
    writeFileSync(join(dir, 'results/synthetic-run.json'), JSON.stringify(run));
  });
  assert.equal(code, 1, out);
  assert.match(out, /^\(a\) fail .*shock 5%: LTV after borrow 40% is not within/m);
});

test('a sale split across several transactions needs every one of their logs', () => {
  const split = (dir) => {
    const run = synthetic();
    const r = run.shocks[2].rounds[1];
    r.sellTxs = [r.sellTx, 'SYN-sell-20-2b'];
    delete r.sellTx;
    writeFileSync(join(dir, 'results/synthetic-run.json'), JSON.stringify(run));
    return r.sellTxs;
  };
  const ok = withCopy((dir) => {
    const [first] = split(dir);
    cpSync(join(dir, `logs/${first}.log`), join(dir, 'logs/SYN-sell-20-2b.log'));
  });
  assert.equal(ok.code, 0, ok.out);
  const missing = withCopy((dir) => split(dir));
  assert.equal(missing.code, 1, missing.out);
  assert.match(missing.out, /^\(e\) fail .*shock 20% round 2: sale log missing or failed/m);
});

test('a sale cut short by the pool running out of liquidity is evidence, a plain failure is not', () => {
  const exhaust = (logText) => (dir) => {
    const run = synthetic();
    const r = run.shocks[2].rounds[1];
    r.saleFailedTx = 'SYN-sell-20-2-fail';
    r.collateralUnsoldAtomic = '1';
    writeFileSync(join(dir, 'results/synthetic-run.json'), JSON.stringify(run));
    writeFileSync(join(dir, 'logs/SYN-sell-20-2-fail.log'), logText);
  };
  const ok = withCopy(exhaust('Program SYNTHETIC_SWAP invoke [1]\nProgram log: Error Code: LiquidityInsufficient. Error Number: 6016.\nProgram SYNTHETIC_SWAP failed: custom program error: 0x1780\n'));
  assert.equal(ok.code, 0, ok.out);
  const other = withCopy(exhaust('Program SYNTHETIC_SWAP failed: exceeded CUs meter\n'));
  assert.equal(other.code, 1, other.out);
  assert.match(other.out, /^\(e\) fail .*shock 20% round 2: sale log missing or failed/m);
});

test('verify reports "not run" when there are no results', () => {
  const dir = mkdtempSync(join(tmpdir(), 'undertow-empty-'));
  try {
    const { code, out } = verify(dir, dir);
    assert.equal(code, 0, out);
    assert.equal((out.match(/^\([a-g]\) not run/gm) ?? []).length, 7, out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
