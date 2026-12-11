// Latency tax: same strategy, fills at s+0 vs the real s+2.
//   node tools/latency.ts <kit dir> [params json]

import { createStrategy, DEFAULT_PARAMS, type Params } from '../strategy.ts';
import { loadDataset, makeHello, phaseSeed, simulate } from './sim.ts';

const kit = process.argv[2];
const overrides = process.argv[3] !== undefined && process.argv[3].startsWith('{') ? (JSON.parse(process.argv[3]) as Partial<Params>) : {};
const ds = loadDataset(kit);
const hello = makeHello(phaseSeed('pilot-pumpfun-replay', 'dev', ds.sha256));
const params = { ...DEFAULT_PARAMS, ...overrides };
const real = simulate(ds, hello, createStrategy(params));
const zero = { ...hello, latency_slots: 0 };
const instant = simulate(ds, zero, createStrategy(params));
const sol = (x: bigint) => (Number(x) / 1e9).toFixed(3);
console.log(`latency s+2 net ${sol(real.netPnl)} trips ${real.trips.length} wins ${real.trips.filter((t) => t.pnl > 0n).length} dd ${real.maxDrawdown.toFixed(3)}`);
console.log(`latency s+0 net ${sol(instant.netPnl)} trips ${instant.trips.length} wins ${instant.trips.filter((t) => t.pnl > 0n).length} dd ${instant.maxDrawdown.toFixed(3)}`);
console.log(`latency tax ${sol(real.netPnl - instant.netPnl)} SOL`);
