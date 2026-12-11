// Dip-vs-spike ordering: within 500 slots after first-tradable, does the min come
// before the max (dip then spike: wide stop + TP wins) or after (spike then dump)?
// Also: what share of coins ever reach +30%/+50%/+100% after entry, and how fast?
//   node tools/order.ts <kit dir>

import { loadDataset } from './sim.ts';

const kit = process.argv[2];
const ds = loadDataset(kit);
const series = new Map<string, { slot: number; price: number; rq: number }[]>();
for (const e of ds.events) {
  if (e.event !== 'TradeEvent') continue;
  let s = series.get(e.mint);
  if (!s) {
    s = [];
    series.set(e.mint, s);
  }
  s.push({ slot: e.slot, price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves), rq: Number(e.real_quote_reserves) / 1e9 });
}
let n = 0;
let minFirst = 0;
const reach = { p30: 0, p50: 0, p100: 0, p200: 0 };
const timeTo = { p30: [] as number[], p50: [] as number[], p100: [] as number[] };
for (const [, arr] of series) {
  const t0idx = arr.findIndex((x) => x.rq >= 5);
  if (t0idx < 0) continue;
  const t0 = arr[t0idx]!.slot;
  const p0 = arr[t0idx]!.price;
  const win = arr.filter((x) => x.slot > t0 && x.slot <= t0 + 500);
  if (win.length === 0) continue;
  n++;
  let minV = Infinity;
  let minSlot = 0;
  let maxV = -Infinity;
  let maxSlot = 0;
  for (const x of win) {
    const r = x.price / p0;
    if (r < minV) {
      minV = r;
      minSlot = x.slot;
    }
    if (r > maxV) {
      maxV = r;
      maxSlot = x.slot;
    }
  }
  if (minSlot < maxSlot) minFirst++;
  for (const [key, thr] of [['p30', 1.3], ['p50', 1.5], ['p100', 2], ['p200', 3]] as const) {
    const hit = win.find((x) => x.price / p0 >= thr);
    if (hit) {
      reach[key]++;
      (timeTo as any)[key]?.push(hit.slot - t0);
    }
  }
}
const med = (a: number[]) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? s[Math.floor(s.length / 2)] : -1;
};
console.log(`coins ${n} min-before-max ${(minFirst / n).toFixed(2)}`);
console.log(`reach +30%: ${(reach.p30 / n).toFixed(2)} median slots ${med(timeTo.p30)}`);
console.log(`reach +50%: ${(reach.p50 / n).toFixed(2)} median slots ${med(timeTo.p50)}`);
console.log(`reach +100%: ${(reach.p100 / n).toFixed(2)} median slots ${med(timeTo.p100)}`);
console.log(`reach +200%: ${(reach.p200 / n).toFixed(2)}`);
