// Dataset audit: per-coin peak multiple from first tradable price, and sim trip stats.
//   node tools/audit.ts <kit dir> [params json]

import { createStrategy, DEFAULT_PARAMS, type Params } from '../strategy.ts';
import { loadDataset, makeHello, phaseSeed, simulate } from './sim.ts';

const kit = process.argv[2];
const overrides = process.argv[3] !== undefined && process.argv[3].startsWith('{') ? (JSON.parse(process.argv[3]) as Partial<Params>) : {};
const ds = loadDataset(kit);
const hello = makeHello(phaseSeed('pilot-pumpfun-replay', 'dev', ds.sha256));

// Per-coin: first slot where real SOL >= 5 (tradable for a 0.05 stake), price then;
// peak price after that slot; completion.
const info = new Map<string, { first: number; price0: number; peak: number; complete: boolean; rqMax: number }>();
for (const e of ds.events) {
  if (e.event === 'CreateEvent') {
    info.set(e.mint, { first: -1, price0: 0, peak: 0, complete: false, rqMax: 0 });
    continue;
  }
  if (e.event === 'TradeEvent') {
    const m = info.get(e.mint);
    if (!m) continue;
    const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
    const rq = Number(e.real_quote_reserves) / 1e9;
    if (rq > m.rqMax) m.rqMax = rq;
    if (m.first < 0 && rq >= 5) {
      m.first = e.slot;
      m.price0 = price;
      m.peak = price;
    } else if (m.first >= 0 && price > m.peak) {
      m.peak = price;
    }
    continue;
  }
  if (e.event === 'CompleteEvent') {
    const m = info.get(e.mint);
    if (m) m.complete = true;
  }
}
const tradable = [...info.values()].filter((m) => m.first >= 0);
const mult = (m: { price0: number; peak: number }) => (m.price0 > 0 ? m.peak / m.price0 : 0);
const buckets: Record<string, number> = { '>=10x': 0, '5-10x': 0, '3-5x': 0, '2-3x': 0, '1.5-2x': 0, '1.2-1.5x': 0, '<1.2x': 0 };
for (const m of tradable) {
  const x = mult(m);
  if (x >= 10) buckets['>=10x']!++;
  else if (x >= 5) buckets['5-10x']!++;
  else if (x >= 3) buckets['3-5x']!++;
  else if (x >= 2) buckets['2-3x']!++;
  else if (x >= 1.5) buckets['1.5-2x']!++;
  else if (x >= 1.2) buckets['1.2-1.5x']!++;
  else buckets['<1.2x']!++;
}
console.log(`coins created ${info.size} tradable(>=5 real SOL) ${tradable.length} completed ${[...info.values()].filter((m) => m.complete).length}`);
console.log('peak-multiple buckets from first tradable price:', JSON.stringify(buckets));
const top = [...info.entries()].map(([mint, m]) => ({ mint, x: mult(m), rqMax: m.rqMax })).sort((a, b) => b.x - a.x).slice(0, 15);
for (const t of top) console.log(`  ${t.mint.slice(0, 12)} ${t.x.toFixed(1)}x rqMax ${t.rqMax.toFixed(1)}`);

// Sim trip stats for the strategy.
const params = { ...DEFAULT_PARAMS, ...overrides };
const r = simulate(ds, hello, createStrategy(params));
const pnls = r.trips.map((t) => Number(t.pnl) / 1e9).sort((a, b) => a - b);
const sum = (a: number[]) => a.reduce((s, v) => s + v, 0);
console.log(`sim net ${Number(r.netPnl) / 1e9} trips ${r.trips.length} wins ${r.trips.filter((t) => t.pnl > 0n).length}`);
console.log(`trip pnl: min ${pnls[0]?.toFixed(3)} p10 ${pnls[Math.floor(pnls.length * 0.1)]?.toFixed(3)} median ${pnls[Math.floor(pnls.length / 2)]?.toFixed(3)} p90 ${pnls[Math.floor(pnls.length * 0.9)]?.toFixed(3)} max ${pnls[pnls.length - 1]?.toFixed(3)}`);
console.log(`gains sum ${sum(pnls.filter((v) => v > 0)).toFixed(3)} losses sum ${sum(pnls.filter((v) => v <= 0)).toFixed(3)}`);
const holds = r.trips.map((t) => t.close - t.open).sort((a, b) => a - b);
console.log(`hold slots: median ${holds[Math.floor(holds.length / 2)]} p90 ${holds[Math.floor(holds.length * 0.9)]} max ${holds[holds.length - 1]}`);
// Which >=2x coins did the bot trade, and what did it make on them?
const traded = new Map(r.trips.map((t) => [t.mint, Number(t.pnl) / 1e9]));
let missed = 0;
let missedGain = 0;
for (const [mint, m] of info) {
  const x = mult(m);
  if (x < 2 || m.first < 0) continue;
  const got = traded.get(mint);
  if (got === undefined) {
    missed++;
    missedGain += 0.05 * (x - 1);
  }
}
console.log(`>=2x coins: ${[...info.values()].filter((m) => m.first >= 0 && mult(m) >= 2).length}, missed entirely: ${missed}, naive forgone (0.05 stake, sell at peak) ${missedGain.toFixed(3)} SOL`);
