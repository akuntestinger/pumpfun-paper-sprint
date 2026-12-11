// tools/audit.ts — static audit of the entry's shipped code.
//
// Checks, without running anything:
//   1. No network, randomness, clock or environment access in main.ts /
//      strategy.ts (the harness determinism gate: two executions must
//      produce byte-identical action logs).
//   2. The locked constants are present with their locked values
//      (stake 0.01 SOL, TP +8%, SL -8%, max hold 30, <= 5 positions,
//      <= 16 orders per reply, buys <= 97% of the size cap).
//   3. The vendor SDK is byte-identical to the kit's SDK.
//   4. The repo layout is complete (main.ts, strategy.ts, tools/,
//      README.md, LICENSE, .makefun/owner.json; no .makefun/freshness.json).
//
// Usage:
//   node tools/audit.ts [--repo <repo dir>] [--kit <kit dir>]
// Defaults: repo = the repo root, kit = ../../kit.
// Exits 1 on any failure.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const BANNED_PATTERNS: { pattern: RegExp; why: string }[] = [
  { pattern: /\bDate\s*\./, why: 'clock access (Date)' },
  { pattern: /\bperformance\s*\.\s*now\b/, why: 'clock access (performance.now)' },
  { pattern: /\bMath\s*\.\s*random\b/, why: 'randomness (Math.random)' },
  { pattern: /\bprocess\s*\.\s*env\b/, why: 'environment access (process.env)' },
  { pattern: /\bfetch\s*\(/, why: 'network access (fetch)' },
  { pattern: /\bhttp\b/, why: 'network access (http)' },
  { pattern: /\bWebSocket\b/, why: 'network access (WebSocket)' },
  { pattern: /require\s*\(\s*['"]node:(net|http|https|dgram)['"]/, why: 'network module' },
  { pattern: /from\s+['"]node:(net|http|https|dgram)['"]/, why: 'network module' },
  { pattern: /\bchild_process\b/, why: 'process spawning' },
];

const LOCKED_CONSTANTS: { pattern: RegExp; label: string }[] = [
  { pattern: /stakeLamports:\s*LAMPORTS_PER_SOL\s*\/\s*100n/, label: 'stake 0.01 SOL (LAMPORTS_PER_SOL / 100n)' },
  { pattern: /takeProfitBps:\s*800n/, label: 'take-profit +8% (800 bps)' },
  { pattern: /stopLossBps:\s*800n/, label: 'stop-loss -8% (800 bps)' },
  { pattern: /maxHoldSlots:\s*30\b/, label: 'max hold 30 slots' },
  { pattern: /maxOpenPositions:\s*5\b/, label: 'max 5 open positions' },
  { pattern: /maxOrdersPerBatch:\s*16\b/, label: 'max 16 orders per reply' },
  { pattern: /sizeCapUseBps:\s*9700n/, label: 'buys <= 97% of the size cap (9700 bps)' },
  { pattern: /maxSlippageBps:\s*500\b/, label: 'max slippage 500 bps' },
];

function parseArgs(argv: string[]): { repo: string; kit: string } {
  const here = dirname(fileURLToPath(import.meta.url));
  const args = { repo: resolve(here, '..'), kit: resolve(here, '..', '..', 'kit') };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--repo' && argv[i + 1] !== undefined) args.repo = resolve(argv[++i]);
    else if (argv[i] === '--kit' && argv[i + 1] !== undefined) args.kit = resolve(argv[++i]);
  }
  return args;
}

function main(): void {
  const { repo, kit } = parseArgs(process.argv.slice(2));
  let failures = 0;
  const fail = (msg: string): void => {
    failures += 1;
    console.log(`  FAIL: ${msg}`);
  };
  const pass = (msg: string): void => {
    console.log(`  ok: ${msg}`);
  };

  console.log('audit: determinism + locked constants + layout');

  // 1. No banned constructs in the shipped decision code.
  for (const file of ['main.ts', 'strategy.ts']) {
    const path = join(repo, file);
    const text = readFileSync(path, 'utf8');
    for (const { pattern, why } of BANNED_PATTERNS) {
      if (pattern.test(text)) fail(`${file} contains ${why}`);
    }
    pass(`${file}: no network / random / clock / env usage`);
  }

  // 2. Locked constants present with locked values.
  const strategy = readFileSync(join(repo, 'strategy.ts'), 'utf8');
  for (const { pattern, label } of LOCKED_CONSTANTS) {
    if (pattern.test(strategy)) pass(`strategy.ts: ${label}`);
    else fail(`strategy.ts: missing or changed locked constant: ${label}`);
  }

  // 3. Vendor SDK byte-identical to the kit SDK.
  const kitSdk = readFileSync(join(kit, 'sdk', 'ts', 'makefun-bot.ts'));
  const vendorSdk = readFileSync(join(repo, 'vendor', 'makefun-bot.ts'));
  const kitHash = createHash('sha256').update(kitSdk).digest('hex');
  const vendorHash = createHash('sha256').update(vendorSdk).digest('hex');
  if (kitHash === vendorHash) pass('vendor/makefun-bot.ts is byte-identical to the kit SDK');
  else fail(`vendor/makefun-bot.ts differs from the kit SDK (kit ${kitHash}, vendor ${vendorHash})`);

  // 4. Layout complete.
  const required = [
    'main.ts',
    'strategy.ts',
    'tools/sim.ts',
    'tools/backtest.ts',
    'tools/sweep.ts',
    'tools/audit.ts',
    'README.md',
    'LICENSE',
    '.makefun/owner.json',
  ];
  for (const file of required) {
    if (existsSync(join(repo, file))) pass(`present: ${file}`);
    else fail(`missing: ${file}`);
  }
  if (existsSync(join(repo, '.makefun', 'freshness.json'))) {
    fail('.makefun/freshness.json must NOT exist for a GitHub-repo entry');
  } else {
    pass('no .makefun/freshness.json (correct for a GitHub-repo entry)');
  }

  // 5. owner.json names exactly the payout wallet.
  const owner = JSON.parse(readFileSync(join(repo, '.makefun', 'owner.json'), 'utf8')) as { wallet?: unknown };
  if (owner.wallet === 'CeBC4mb8e1aaCBUcRmJydXBT2GWuccTCxqk18SN1KySx') {
    pass('.makefun/owner.json names the payout wallet');
  } else {
    fail('.makefun/owner.json does not name the expected payout wallet');
  }

  console.log(failures === 0 ? 'audit: PASS (0 failures)' : `audit: FAIL (${failures} failure${failures === 1 ? '' : 's'})`);
  if (failures > 0) process.exitCode = 1;
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) main();
