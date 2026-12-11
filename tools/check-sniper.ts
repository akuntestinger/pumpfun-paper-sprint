// Validate tools/sim.ts against grade-local by running the sniper pilot through it.
//   node tools/check-sniper.ts <kit dir>

import { createStrategy } from '../../u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c-kit/baselines/pilot/sniper/strategy.ts';
import { loadDataset, makeHello, phaseSeed, simulate } from './sim.ts';

const kit = process.argv[2];
const ds = loadDataset(kit);
const hello = makeHello(phaseSeed('pilot-pumpfun-replay', 'dev', ds.sha256));
const r = simulate(ds, hello, createStrategy() as any);
const sol = (x: bigint) => (Number(x) / 1e9).toFixed(6);
console.log(`sniper via sim: net ${sol(r.netPnl)} fills ${r.fills} coins ${r.mints} trips ${r.trips.length} dd ${r.maxDrawdown.toFixed(4)} rejected ${r.rejected} failed ${r.failed}`);
console.log('grade-local gave: net -0.464070 fills 844 coins 351 trips 351 dd 0.0509 rejected 0 failed 17');
