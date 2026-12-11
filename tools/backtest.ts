// tools/backtest.ts — report the dev-window result of a sim run.
//
// Reads the fills + equity files tools/sim.ts wrote for one run and
// reports: Net PnL in SOL, distinct mints traded, fills, max drawdown,
// the guardrail verdict, and the per-coin PnL concentration (how much of
// the PnL came from the 3 best coins). All cash accounting is recomputed
// from the fills, so this is an independent check of the sim's summary.
//
// Fill cash semantics (the same ones tools/sim.ts uses):
//   buy filled:    cash -= quote_lamports + tx_fee_lamports
//   sell filled:   cash += quote_lamports - tx_fee_lamports
//                  (quote_lamports is net of curve fees; writeoffs pay 0)
//   failed:        cash -= tx_fee_lamports
//   rejected:      no cash movement
// Harness closes (_complete_ / _flatten_ / _writeoff_) are sell fills.
//
// Usage:
//   node tools/backtest.ts [--fills <fills.jsonl>] [--equity <equity.jsonl>]
// Defaults: tools/out/sim.run1.fills.jsonl and .equity.jsonl.

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const LAMPORTS_PER_SOL = 1_000_000_000n;
const CAPITAL_LAMPORTS = 10_000_000_000n;

interface FillRow {
  client_id: string;
  mint: string;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected' | 'failed';
  quote_lamports: string;
  token_amount: string;
  tx_fee_lamports: string;
}

function parseArgs(argv: string[]): { fills: string; equity: string } {
  const here = dirname(fileURLToPath(import.meta.url));
  const args = {
    fills: resolve(here, 'out', 'sim.run1.fills.jsonl'),
    equity: resolve(here, 'out', 'sim.run1.equity.jsonl'),
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--fills' && argv[i + 1] !== undefined) args.fills = resolve(argv[++i]);
    else if (argv[i] === '--equity' && argv[i + 1] !== undefined) args.equity = resolve(argv[++i]);
  }
  return args;
}

function main(): void {
  const { fills, equity } = parseArgs(process.argv.slice(2));
  const fillRows = readFileSync(fills, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as FillRow);

  let cash = CAPITAL_LAMPORTS;
  let buys = 0;
  let sells = 0;
  let rejected = 0;
  let failed = 0;
  const coinPnl = new Map<string, bigint>();
  const coinBought = new Map<string, bigint>();
  const coinSold = new Set<string>();
  const addPnl = (mint: string, delta: bigint): void => {
    coinPnl.set(mint, (coinPnl.get(mint) ?? 0n) + delta);
  };

  for (const fill of fillRows) {
    const quote = BigInt(fill.quote_lamports);
    const txFee = BigInt(fill.tx_fee_lamports);
    if (fill.status === 'rejected') {
      rejected += 1;
      continue;
    }
    if (fill.status === 'failed') {
      failed += 1;
      cash -= txFee;
      addPnl(fill.mint, -txFee);
      continue;
    }
    if (fill.side === 'buy') {
      buys += 1;
      cash -= quote + txFee;
      addPnl(fill.mint, -(quote + txFee));
      coinBought.set(fill.mint, (coinBought.get(fill.mint) ?? 0n) + quote);
    } else {
      sells += 1;
      cash += quote - txFee;
      addPnl(fill.mint, quote - txFee);
      coinSold.add(fill.mint);
    }
  }

  let distinctMints = 0;
  let roundTripMints = 0;
  for (const [mint, bought] of coinBought) {
    if (!coinSold.has(mint)) continue;
    distinctMints += 1;
    if (bought >= 10_000_000n) roundTripMints += 1;
  }

  const equityRows = readFileSync(equity, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as { equity_lamports: number });
  let peak = Number(CAPITAL_LAMPORTS);
  let maxDrawdown = 0;
  for (const row of equityRows) {
    if (row.equity_lamports > peak) peak = row.equity_lamports;
    const dd = peak > 0 ? (peak - row.equity_lamports) / peak : 0;
    if (dd > maxDrawdown) maxDrawdown = dd;
  }

  const netPnl = cash - CAPITAL_LAMPORTS;
  const netPnlSol = Number(netPnl) / Number(LAMPORTS_PER_SOL);
  const topCoins = [...coinPnl.entries()]
    .sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : 0))
    .slice(0, 3);
  const top3Sum = topCoins.reduce((sum, [, pnl]) => sum + pnl, 0n);
  const pnlWithoutTop3 = netPnl - top3Sum;

  console.log('backtest (dev window, local sim approximation)');
  console.log(`  net PnL            ${netPnlSol.toFixed(6)} SOL (${netPnl.toString()} lamports)`);
  console.log(`  final cash         ${(Number(cash) / Number(LAMPORTS_PER_SOL)).toFixed(6)} SOL`);
  console.log(`  fills              ${fillRows.length} (buys ${buys}, sells ${sells}, rejected ${rejected}, failed ${failed})`);
  console.log(`  distinct mints     ${distinctMints} (round trips >= 0.01 SOL: ${roundTripMints})`);
  console.log(`  max drawdown       ${(maxDrawdown * 100).toFixed(2)}%`);
  console.log('  top 3 coins by PnL:');
  for (const [mint, pnl] of topCoins) {
    console.log(`    ${mint}  ${(Number(pnl) / Number(LAMPORTS_PER_SOL)).toFixed(6)} SOL`);
  }
  console.log(
    `  PnL without top 3  ${(Number(pnlWithoutTop3) / Number(LAMPORTS_PER_SOL)).toFixed(6)} SOL`,
  );
  const guardrails = roundTripMints >= 20 && maxDrawdown <= 0.5;
  console.log(
    `  guardrails         ${guardrails ? 'PASS' : 'FAIL'} ` +
      `(need >= 20 round-trip mints and max drawdown <= 50%)`,
  );
  if (netPnlSol <= 0) {
    console.log(
      '  note: net PnL <= 0, so this entry would keep its rank but win no prize; ' +
        'it is a free lottery ticket on the fresh 6h final, not a positive-expectancy play.',
    );
  }
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) main();
