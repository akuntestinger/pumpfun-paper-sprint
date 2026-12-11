// tools/sweep.ts — diagnostic parameter sweep (DOES NOT change the entry).
//
// Runs the locked strategy's in-process replay over the dev dataset with
// different take-profit / max-hold cells, to show what the alternatives
// would have done. The shipped bot always uses LOCKED_CONFIG (TP +8%,
// max hold 30 slots); a variant is adopted only if it beats the locked
// strategy on dev PnL AND keeps the guardrails with margin AND the parent
// approves — none of that is decided here.
//
// Grid: TP in {8%, 20%, 40%} x maxHold in {30, 120, 300} slots.
// Prints dev net PnL (SOL), round-trip mints, max drawdown per cell.
//
// Usage:
//   node tools/sweep.ts [--kit <kit dir>]
// Default kit: ../../kit.

import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inProcessFactory, runReplay } from './sim.ts';
import { LOCKED_CONFIG, createStrategy } from '../strategy.ts';

const LAMPORTS_PER_SOL = 1_000_000_000n;

function parseArgs(argv: string[]): { kit: string } {
  const here = dirname(fileURLToPath(import.meta.url));
  const args = { kit: resolve(here, '..', '..', 'kit') };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--kit' && argv[i + 1] !== undefined) args.kit = resolve(argv[++i]);
  }
  return args;
}

async function main(): Promise<void> {
  const { kit } = parseArgs(process.argv.slice(2));
  const takeProfits = [800n, 2000n, 4000n];
  const maxHolds = [30, 120, 300];

  console.log('sweep (diagnostic only — shipped constants stay locked)');
  console.log('TP\\maxHold |   30 slots   |  120 slots   |  300 slots   ');
  console.log('----------------------------------------------------------');
  for (const tp of takeProfits) {
    const cells: string[] = [];
    for (const hold of maxHolds) {
      const strategy = createStrategy({ ...LOCKED_CONFIG, takeProfitBps: tp, maxHoldSlots: hold });
      const result = await runReplay({
        kitDir: kit,
        makeDecide: inProcessFactory((state, batch) => strategy.onBatch(state, batch)),
        label: `tp${tp}-hold${hold}`,
      });
      const pnlSol = Number(result.netPnlLamports) / Number(LAMPORTS_PER_SOL);
      const mark = result.roundTripMints >= 20 && result.maxDrawdown <= 0.5 ? '' : ' *';
      cells.push(
        `${pnlSol >= 0 ? '+' : ''}${pnlSol.toFixed(3)} SOL${mark} (${result.roundTripMints}m/${(result.maxDrawdown * 100).toFixed(1)}%)`,
      );
    }
    console.log(`  +${Number(tp) / 100}%     | ${cells[0].padEnd(13)} | ${cells[1].padEnd(13)} | ${cells[2].padEnd(13)}`);
  }
  console.log('(* = guardrails missed in that cell; m = round-trip mints, % = max drawdown)');
  console.log('Locked strategy ships as-is: TP +8%, max hold 30 slots.');
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}
