// Entry-timing analysis: what does the price do AFTER a coin first becomes tradable
// (real SOL >= 5)? If the typical path dumps immediately, buying at first-tradable is
// buying the top and a delay (or a dip entry) is needed.
//   node tools/timing.ts <kit dir>

import { loadDataset } from './sim.ts';

const kit = process.argv[2];
const ds = loadDataset(kit);

// Per mint: list of (slot, price, rq) trades in order.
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
const q = (a: number[], p: number) => {
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(s.length * p))];
};
const rel = (arr: { slot: number; price: number; rq: number }[], t0: number, horizon: number, fn: (xs: number[]) => number) => {
  const p0 = arr.find((x) => x.slot >= t0)?.price ?? 0;
  if (p0 <= 0) return null;
  const xs = arr.filter((x) => x.slot > t0 && x.slot <= t0 + horizon).map((x) => x.price / p0);
  if (xs.length === 0) return null;
  return fn(xs);
};
let n = 0;
const after100: number[] = [];
const after500: number[] = [];
const min500: number[] = [];
const max500: number[] = [];
for (const [, arr] of series) {
  const t0 = arr.find((x) => x.rq >= 5)?.slot;
  if (t0 === undefined) continue;
  n++;
  const a100 = rel(arr, t0, 100, (xs) => xs[xs.length - 1]!);
  const a500 = rel(arr, t0, 500, (xs) => xs[xs.length - 1]!);
  const mn = rel(arr, t0, 500, (xs) => Math.min(...xs));
  const mx = rel(arr, t0, 500, (xs) => Math.max(...xs));
  if (a100 !== null) after100.push(a100);
  if (a500 !== null) after500.push(a500);
  if (mn !== null) min500.push(mn);
  if (mx !== null) max500.push(mx);
}
console.log(`tradable coins ${n}`);
console.log(`price +100 slots / entry: p10 ${q(after100, 0.1).toFixed(2)} median ${q(after100, 0.5).toFixed(2)} p90 ${q(after100, 0.9).toFixed(2)} share>1 ${(after100.filter((v) => v > 1).length / after100.length).toFixed(2)}`);
console.log(`price +500 slots / entry: p10 ${q(after500, 0.1).toFixed(2)} median ${q(after500, 0.5).toFixed(2)} p90 ${q(after500, 0.9).toFixed(2)} share>1 ${(after500.filter((v) => v > 1).length / after500.length).toFixed(2)}`);
console.log(`min within 500 slots / entry: p10 ${q(min500, 0.1).toFixed(2)} median ${q(min500, 0.5).toFixed(2)} p90 ${q(min500, 0.9).toFixed(2)}`);
console.log(`max within 500 slots / entry: p10 ${q(max500, 0.1).toFixed(2)} median ${q(max500, 0.5).toFixed(2)} p90 ${q(max500, 0.9).toFixed(2)}`);
