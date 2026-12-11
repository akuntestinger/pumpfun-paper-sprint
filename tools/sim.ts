// tools/sim.ts — local replay harness for the Pump.fun Paper Sprint bot.
//
// Feeds the kit dev dataset to the bot exactly the way the grader's
// agent-fun/replay/v2 harness does: a `hello` line, then one `batch` per
// slot (events, marks, fills, account), then `done`. Orders decided on the
// batch for slot s fill at slot s + 2 (latency_slots), against the bonding
// curve's constant-product reserves, with the competition's fees
// (protocol 95 bps + creator 30 bps fallbacks, base 5,000 + priority
// 100,000 lamports per tx, 200 bps seeded failed-tx rate).
//
// This is a LOCAL approximation of the grader, written from the protocol
// schema and the SDK docstrings — not the house harness (which lives in
// kit/harness/ and is not read here). Approximations, stated plainly:
//   * Fills execute against the post-trade reserves of the first slot with
//     events at or after slot s + 2 (the real harness may use a different
//     intra-slot ordering).
//   * Failed transactions are decided by a deterministic hash of
//     (seed, client_id); the real harness seeds its 200 bps failure rate
//     its own way, so the exact failing orders may differ.
//   * Slippage is checked against the decision-time reserves the bot saw.
//   * The final flatten happens after the last event slot and its proceeds
//     are folded into the final cash; the real harness reports flatten
//     fills as `_flatten_` closes.
// The official number comes from `grade-local` (run by the parent); this
// tool exists to verify determinism, guardrails and approximate PnL.
//
// Usage:
//   node tools/sim.ts [--kit <kit dir>] [--bot <repo dir>] [--out <prefix>]
// Defaults: kit = ../../kit, bot = the repo root, out = tools/out/sim.
// Runs the bot TWICE over the dataset and compares the action logs
// byte for byte (the harness determinism gate). Writes, per run:
//   <prefix>.run<N>.actions.log  — the bot's replies, one JSON line per batch
//   <prefix>.run<N>.fills.jsonl  — every fill, in resolution order
//   <prefix>.run<N>.equity.jsonl — per-batch equity snapshots (reporting)
//   <prefix>.summary.json        — metrics + determinism verdict

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  appendFileSync,
  createReadStream,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createGunzip } from 'node:zlib';
import {
  BPS,
  BotState,
  LAMPORTS_PER_SOL,
  type Account,
  type Batch,
  type ChainEvent,
  type Fill,
  type Hello,
  type Order,
  type OrderInput,
} from '../vendor/makefun-bot.ts';

// ---------------------------------------------------------------------------
// Constants (from kit/competition.yaml — the same numbers hello carries)
// ---------------------------------------------------------------------------

const CAPITAL_LAMPORTS = 10_000_000_000n; // 10 SOL
const MAX_OPEN_POSITIONS = 5;
const MAX_ORDER_BPS_OF_REAL_RESERVE = 100; // 1%
const MAX_ORDERS_PER_BATCH = 16;
const LATENCY_SLOTS = 2;
const PROTOCOL_BPS_FALLBACK = 95;
const CREATOR_BPS_FALLBACK = 30;
const BASE_FEE_LAMPORTS = 5_000n;
const PRIORITY_FEE_LAMPORTS = 100_000n;
const FAILED_TX_BPS = 200;
const TX_FEE_LAMPORTS = BASE_FEE_LAMPORTS + PRIORITY_FEE_LAMPORTS; // 105,000
const CURVE_FEE_BPS = BigInt(PROTOCOL_BPS_FALLBACK + CREATOR_BPS_FALLBACK); // 125
const PUMP_PROGRAM_ID = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';

// ---------------------------------------------------------------------------
// Decide handle: how the engine gets orders for a batch
// ---------------------------------------------------------------------------

export interface DecideHandle {
  decide(batch: Batch): Promise<readonly OrderInput[]>;
  finish(account: Account): Promise<void>;
}

export type DecideFactory = (hello: Hello) => Promise<DecideHandle> | DecideHandle;

/** In-process decide factory (used by tools/sweep.ts): drive a strategy
 *  object directly through the SDK's BotState, no child process. */
export function inProcessFactory(
  onBatch: (state: BotState, batch: Batch) => readonly OrderInput[] | void | null | undefined,
): DecideFactory {
  return (hello: Hello): DecideHandle => {
    const state = new BotState(hello);
    return {
      async decide(batch: Batch): Promise<readonly OrderInput[]> {
        state.applyBatch(batch);
        const raw = onBatch(state, batch);
        const orders = state.toOrders(raw);
        state.recordOrders(orders);
        return orders;
      },
      async finish(): Promise<void> {},
    };
  };
}

// ---------------------------------------------------------------------------
// Market state
// ---------------------------------------------------------------------------

interface CurveState {
  mint: string;
  virtualToken: bigint;
  virtualQuote: bigint;
  realToken: bigint;
  realQuote: bigint;
  complete: boolean;
}

interface PositionState {
  tokens: bigint;
  cost: bigint;
}

interface PendingOrder {
  order: Order;
  decidedSlot: number;
  executeSlot: number;
  decisionVs: bigint;
  decisionVt: bigint;
  rejectedReason: string | null;
}

export interface ReplayResult {
  batches: number;
  fills: number;
  buys: number;
  sells: number;
  rejected: number;
  failed: number;
  distinctMints: number;
  roundTripMints: number;
  netPnlLamports: string;
  finalCashLamports: string;
  maxDrawdown: number;
  topCoins: { mint: string; pnlLamports: string }[];
  actionLogSha256: string | null;
}

// ---------------------------------------------------------------------------
// Curve math (constant product on virtual reserves)
// ---------------------------------------------------------------------------

function curveBuyTokens(vs: bigint, vt: bigint, quoteNet: bigint): bigint {
  if (vs <= 0n || vt <= 0n || quoteNet <= 0n) return 0n;
  return vt - (vs * vt) / (vs + quoteNet);
}

function curveSellQuote(vs: bigint, vt: bigint, tokens: bigint): bigint {
  if (vs <= 0n || vt <= 0n || tokens <= 0n) return 0n;
  return (vs * tokens) / (vt + tokens);
}

/** Deterministic failed-tx draw: FNV-1a over (seed, client_id). Fails when
 *  the draw falls in the lowest FAILED_TX_BPS of 10,000. */
function txFails(seed: string, clientId: string): boolean {
  let hash = 0xcbf29ce484222325n;
  const text = `${seed}:${clientId}`;
  for (let i = 0; i < text.length; i++) {
    hash ^= BigInt(text.charCodeAt(i));
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return Number(hash % 10000n) < FAILED_TX_BPS;
}

// ---------------------------------------------------------------------------
// Dataset loading
// ---------------------------------------------------------------------------

async function* readEventLines(kitDir: string): AsyncGenerator<ChainEvent> {
  const manifest = JSON.parse(readFileSync(join(kitDir, 'dataset', 'manifest.json'), 'utf8')) as {
    files: { path: string }[];
  };
  for (const file of manifest.files) {
    const stream = createReadStream(join(kitDir, 'dataset', file.path)).pipe(createGunzip());
    let buf = '';
    for await (const chunk of stream) {
      buf += chunk.toString('utf8');
      let idx = buf.indexOf('\n');
      while (idx >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (line.trim() !== '') yield JSON.parse(line) as ChainEvent;
        idx = buf.indexOf('\n');
      }
    }
    if (buf.trim() !== '') yield JSON.parse(buf) as ChainEvent;
  }
}

interface SlotEvents {
  slot: number;
  events: ChainEvent[];
}

async function* readSlots(kitDir: string): AsyncGenerator<SlotEvents> {
  let current: SlotEvents | null = null;
  for await (const event of readEventLines(kitDir)) {
    if (current !== null && event.slot !== current.slot) {
      yield current;
      current = null;
    }
    if (current === null) current = { slot: event.slot, events: [] };
    current.events.push(event);
  }
  if (current !== null) yield current;
}

// ---------------------------------------------------------------------------
// The replay engine
// ---------------------------------------------------------------------------

export async function runReplay(options: {
  kitDir: string;
  makeDecide: DecideFactory;
  outPrefix?: string;
  seed?: string;
  label?: string;
}): Promise<ReplayResult> {
  const kitDir = options.kitDir;
  const seed = options.seed ?? '1';
  const manifest = JSON.parse(readFileSync(join(kitDir, 'dataset', 'manifest.json'), 'utf8')) as {
    universe: { sample: { modulus: number; residue: number } };
  };

  const hello: Hello = {
    type: 'hello',
    protocol: 'agent-fun/replay/v2',
    seed,
    universe: {
      program: PUMP_PROGRAM_ID,
      quote: 'SOL',
      mayhem: 'excluded',
      exclude_cashback: true,
      sample: { hash: 'sha256', modulus: manifest.universe.sample.modulus, residue: manifest.universe.sample.residue },
    },
    capital: { lamports: CAPITAL_LAMPORTS.toString() },
    caps: {
      max_open_positions: MAX_OPEN_POSITIONS,
      max_order_bps_of_real_reserve: MAX_ORDER_BPS_OF_REAL_RESERVE,
      max_orders_per_batch: MAX_ORDERS_PER_BATCH,
      shorts: false,
      leverage: false,
    },
    latency_slots: LATENCY_SLOTS,
    fees: {
      protocol_bps_fallback: PROTOCOL_BPS_FALLBACK,
      creator_bps_fallback: CREATOR_BPS_FALLBACK,
      base_fee_lamports: BASE_FEE_LAMPORTS.toString(),
      priority_fee_lamports: PRIORITY_FEE_LAMPORTS.toString(),
      failed_tx_bps: FAILED_TX_BPS,
    },
  };

  const handle = await options.makeDecide(hello);

  const curves = new Map<string, CurveState>();
  const positions = new Map<string, PositionState>();
  const pending: PendingOrder[] = [];
  const usedClientIds = new Set<string>();
  let cash = CAPITAL_LAMPORTS;
  let seq = 0;
  let lastSlot = 0;
  let batches = 0;
  let closeCounter = 0;

  // Per-coin PnL bookkeeping (lamports; buys negative, sells positive).
  const coinPnl = new Map<string, bigint>();
  const coinBuyLamports = new Map<string, bigint>();
  const coinSold = new Set<string>();
  const addCoinPnl = (mint: string, delta: bigint): void => {
    coinPnl.set(mint, (coinPnl.get(mint) ?? 0n) + delta);
  };

  // Equity series for max drawdown (reporting only; Number math is fine here).
  const equitySeries: number[] = [Number(CAPITAL_LAMPORTS)];

  const fillsOut: string[] = [];
  const equityOut: string[] = [];
  const actionsHash = createHash('sha256');

  const accountSnapshot = (): Account => ({
    cash_lamports: cash.toString(),
    positions: [...positions.entries()].map(([mint, p]) => ({
      mint,
      token_amount: p.tokens.toString(),
      cost_lamports: p.cost.toString(),
    })),
  });

  const recordFill = (fill: Fill): void => {
    fillsOut.push(JSON.stringify(fill));
  };

  /** Close a position in `mint` at current reserves (harness close on a
   *  CompleteEvent, or the final flatten). Returns the fill to deliver. */
  const closePosition = (mint: string, slot: number, kind: 'complete' | 'flatten'): Fill => {
    const pos = positions.get(mint);
    const curve = curves.get(mint);
    const n = ++closeCounter;
    const clientId = `_${kind}_${n}`;
    if (pos === undefined || curve === undefined) {
      return {
        client_id: clientId, mint, side: 'sell', status: 'filled', reason: null,
        decided_slot: slot, slot, quote_lamports: '0', token_amount: '0',
        fee_lamports: '0', tx_fee_lamports: '0', fee_fallback: true,
      };
    }
    const gross = curveSellQuote(curve.virtualQuote, curve.virtualToken, pos.tokens);
    const curveFee = (gross * CURVE_FEE_BPS) / BPS;
    // Proceeds net of curve fees (this is what the fill reports as
    // quote_lamports); the tx fee is charged on top of it, so the cash
    // actually gained is proceeds - TX_FEE_LAMPORTS.
    const proceeds = gross - curveFee;
    const net = proceeds - TX_FEE_LAMPORTS;
    const tokens = pos.tokens;
    positions.delete(mint);
    if (net > 0n) {
      curve.virtualQuote -= gross;
      curve.virtualToken += tokens;
      curve.realQuote -= gross;
      curve.realToken += tokens;
      cash += net;
      addCoinPnl(mint, net);
      coinSold.add(mint);
      return {
        client_id: clientId, mint, side: 'sell', status: 'filled', reason: null,
        decided_slot: slot, slot, quote_lamports: proceeds.toString(), token_amount: tokens.toString(),
        fee_lamports: curveFee.toString(), tx_fee_lamports: TX_FEE_LAMPORTS.toString(), fee_fallback: true,
      };
    }
    // The close would not cover its own tx fees: tokens written off.
    return {
      client_id: `_writeoff_${n}`, mint, side: 'sell', status: 'filled', reason: null,
      decided_slot: slot, slot, quote_lamports: '0', token_amount: tokens.toString(),
      fee_lamports: curveFee.toString(), tx_fee_lamports: '0', fee_fallback: true,
    };
  };

  /** Execute every pending order whose execute slot has arrived. */
  const executeDue = (slot: number): Fill[] => {
    const fills: Fill[] = [];
    const due = pending.filter((p) => p.executeSlot <= slot);
    for (const p of due) {
      const idx = pending.indexOf(p);
      if (idx >= 0) pending.splice(idx, 1);
      const o = p.order;
      const base: Fill = {
        client_id: o.client_id, mint: o.mint, side: o.side, status: 'filled', reason: null,
        decided_slot: p.decidedSlot, slot, quote_lamports: '0', token_amount: '0',
        fee_lamports: '0', tx_fee_lamports: '0', fee_fallback: true,
      };
      if (p.rejectedReason !== null) {
        fills.push({ ...base, status: 'rejected', reason: p.rejectedReason as Fill['reason'] });
        continue;
      }
      const curve = curves.get(o.mint);
      if (curve === undefined || curve.complete) {
        fills.push({ ...base, status: 'rejected', reason: 'token_complete' });
        continue;
      }
      if (txFails(seed, o.client_id)) {
        // Failed tx: fees paid, nothing traded.
        cash -= TX_FEE_LAMPORTS;
        addCoinPnl(o.mint, -TX_FEE_LAMPORTS);
        fills.push({ ...base, status: 'failed', tx_fee_lamports: TX_FEE_LAMPORTS.toString() });
        continue;
      }
      if (o.side === 'buy') {
        const quote = BigInt(o.quote_lamports);
        if (cash < quote + TX_FEE_LAMPORTS) {
          fills.push({ ...base, status: 'rejected', reason: 'insufficient_cash' });
          continue;
        }
        const committed = new Set<string>(positions.keys());
        for (const other of pending) {
          if (other.order.side === 'buy') committed.add(other.order.mint);
        }
        if (committed.size >= MAX_OPEN_POSITIONS) {
          fills.push({ ...base, status: 'rejected', reason: 'max_open_positions' });
          continue;
        }
        const feeBpsAmount = (quote * CURVE_FEE_BPS) / BPS;
        const netQuote = quote - feeBpsAmount;
        const expected = curveBuyTokens(p.decisionVs, p.decisionVt, netQuote);
        const tokens = curveBuyTokens(curve.virtualQuote, curve.virtualToken, netQuote);
        if (expected > 0n && tokens * BPS < expected * (BPS - 500n)) {
          fills.push({ ...base, status: 'rejected', reason: 'max_slippage' });
          continue;
        }
        curve.virtualQuote += netQuote;
        curve.virtualToken -= tokens;
        curve.realQuote += netQuote;
        curve.realToken -= tokens;
        cash -= quote + TX_FEE_LAMPORTS;
        const pos = positions.get(o.mint) ?? { tokens: 0n, cost: 0n };
        pos.tokens += tokens;
        pos.cost += quote + TX_FEE_LAMPORTS;
        positions.set(o.mint, pos);
        addCoinPnl(o.mint, -(quote + TX_FEE_LAMPORTS));
        coinBuyLamports.set(o.mint, (coinBuyLamports.get(o.mint) ?? 0n) + quote);
        fills.push({
          ...base, quote_lamports: quote.toString(), token_amount: tokens.toString(),
          fee_lamports: feeBpsAmount.toString(), tx_fee_lamports: TX_FEE_LAMPORTS.toString(),
        });
      } else {
        const tokens = BigInt(o.token_amount);
        const pos = positions.get(o.mint);
        if (pos === undefined || pos.tokens < tokens) {
          fills.push({ ...base, status: 'rejected', reason: 'insufficient_tokens' });
          continue;
        }
        const gross = curveSellQuote(curve.virtualQuote, curve.virtualToken, tokens);
        const expected = curveSellQuote(p.decisionVs, p.decisionVt, tokens);
        if (expected > 0n && gross * BPS < expected * (BPS - 500n)) {
          fills.push({ ...base, status: 'rejected', reason: 'max_slippage' });
          continue;
        }
        const curveFee = (gross * CURVE_FEE_BPS) / BPS;
        // Proceeds net of curve fees (what the fill reports as
        // quote_lamports); the tx fee is charged on top, so the cash
        // actually gained is proceeds - TX_FEE_LAMPORTS.
        const proceeds = gross - curveFee;
        const net = proceeds - TX_FEE_LAMPORTS;
        if (net <= 0n) {
          // Sell would not cover its fees: write the tokens off.
          pos.tokens -= tokens;
          if (pos.tokens === 0n) positions.delete(o.mint);
          fills.push({
            ...base, quote_lamports: '0', token_amount: tokens.toString(),
            fee_lamports: curveFee.toString(), fee_fallback: true,
          });
          continue;
        }
        curve.virtualQuote -= gross;
        curve.virtualToken += tokens;
        curve.realQuote -= gross;
        curve.realToken += tokens;
        cash += net;
        pos.tokens -= tokens;
        pos.cost = pos.tokens === 0n ? 0n : (pos.cost * pos.tokens) / (pos.tokens + tokens);
        if (pos.tokens === 0n) positions.delete(o.mint);
        addCoinPnl(o.mint, net);
        coinSold.add(o.mint);
        fills.push({
          ...base, quote_lamports: proceeds.toString(), token_amount: tokens.toString(),
          fee_lamports: curveFee.toString(), tx_fee_lamports: TX_FEE_LAMPORTS.toString(),
        });
      }
    }
    return fills;
  };

  const snapshotEquity = (slot: number): void => {
    let value = Number(cash);
    for (const [mint, pos] of positions) {
      const curve = curves.get(mint);
      if (curve === undefined || curve.virtualToken === 0n) continue;
      const price = Number(curve.virtualQuote) / Number(curve.virtualToken);
      value += Number(pos.tokens) * price;
    }
    equitySeries.push(value);
    equityOut.push(JSON.stringify({ slot, cash_lamports: cash.toString(), equity_lamports: Math.round(value) }));
  };

  // --- main loop: one batch per slot that carries events. -----------------
  for await (const { slot, events } of readSlots(kitDir)) {
    lastSlot = slot;
    // 1. Fold this slot's chain events into the curves.
    const harnessCloses: Fill[] = [];
    for (const event of events) {
      if (event.event === 'CreateEvent') {
        curves.set(event.mint, {
          mint: event.mint,
          virtualToken: BigInt(event.virtual_token_reserves),
          virtualQuote: BigInt(event.virtual_sol_reserves),
          realToken: BigInt(event.real_token_reserves),
          realQuote: 0n,
          complete: false,
        });
      } else if (event.event === 'TradeEvent') {
        const curve = curves.get(event.mint) ?? {
          mint: event.mint,
          virtualToken: 0n, virtualQuote: 0n, realToken: 0n, realQuote: 0n, complete: false,
        };
        curve.virtualToken = BigInt(event.virtual_token_reserves);
        curve.virtualQuote = BigInt(event.virtual_sol_reserves);
        curve.realToken = BigInt(event.real_token_reserves);
        curve.realQuote = BigInt(event.real_sol_reserves);
        curves.set(event.mint, curve);
      } else {
        // CompleteEvent: the curve is done; the harness closes our position.
        const curve = curves.get(event.mint);
        if (curve !== undefined) curve.complete = true;
        if (positions.has(event.mint)) {
          harnessCloses.push(closePosition(event.mint, slot, 'complete'));
        }
      }
    }
    // 2. Execute orders whose latency has elapsed, then collect fills.
    const fills = [...executeDue(slot), ...harnessCloses];
    for (const f of fills) recordFill(f);
    // 3. Build the batch: this slot's events, marks for held/pending
    //    mints, the fills, and the account after those fills.
    const markMints = new Set<string>(positions.keys());
    for (const p of pending) markMints.add(p.order.mint);
    const batch: Batch = {
      type: 'batch',
      seq,
      slot,
      events,
      marks: [...markMints].map((mint) => {
        const c = curves.get(mint);
        return {
          mint,
          slot,
          virtual_token_reserves: (c?.virtualToken ?? 0n).toString(),
          virtual_quote_reserves: (c?.virtualQuote ?? 0n).toString(),
          real_token_reserves: (c?.realToken ?? 0n).toString(),
          real_quote_reserves: (c?.realQuote ?? 0n).toString(),
        };
      }),
      fills,
      account: accountSnapshot(),
    };
    // 4. Ask the bot for this batch's orders.
    const orders = await handle.decide(batch);
    if (orders.length > MAX_ORDERS_PER_BATCH) {
      throw new Error(`batch ${seq}: bot returned ${orders.length} orders, over the ${MAX_ORDERS_PER_BATCH} cap`);
    }
    // 5. Record the reply's orders as pending (fill at slot + latency).
    //    Size-cap and duplicate-id checks happen here, at decision time.
    const buySums = new Map<string, bigint>();
    for (const input of orders) {
      const order = {
        side: input.side,
        client_id: input.client_id ?? `sim-${seq}-${buySums.size}`,
        mint: input.mint,
        ...(input.side === 'buy'
          ? { quote_lamports: input.quote_lamports.toString() }
          : { token_amount: input.token_amount.toString() }),
        max_slippage_bps: input.max_slippage_bps,
      } as Order;
      let rejectedReason: string | null = null;
      if (usedClientIds.has(order.client_id)) rejectedReason = 'duplicate_client_id';
      usedClientIds.add(order.client_id);
      const curve = curves.get(order.mint);
      const decisionVs = curve?.virtualQuote ?? 0n;
      const decisionVt = curve?.virtualToken ?? 0n;
      if (order.side === 'buy' && rejectedReason === null) {
        const quote = BigInt(order.quote_lamports);
        const sum = (buySums.get(order.mint) ?? 0n) + quote;
        buySums.set(order.mint, sum);
        const cap = ((curve?.realQuote ?? 0n) * BigInt(MAX_ORDER_BPS_OF_REAL_RESERVE)) / BPS;
        if (sum > cap) rejectedReason = 'max_order_size';
      }
      pending.push({
        order, decidedSlot: slot, executeSlot: slot + LATENCY_SLOTS,
        decisionVs, decisionVt, rejectedReason,
      });
    }
    actionsHash.update(`${JSON.stringify({ type: 'reply', seq, orders })}\n`);
    snapshotEquity(slot);
    seq += 1;
    batches += 1;
  }

  // --- final flatten: sell every remaining position at final reserves. ---
  const flattenFills: Fill[] = [];
  for (const mint of [...positions.keys()]) {
    flattenFills.push(closePosition(mint, lastSlot, 'flatten'));
  }
  for (const f of flattenFills) recordFill(f);

  await handle.finish(accountSnapshot());

  // --- metrics. ------------------------------------------------------------
  let peak = Number(CAPITAL_LAMPORTS);
  let maxDrawdown = 0;
  for (const equity of equitySeries) {
    if (equity > peak) peak = equity;
    const dd = peak > 0 ? (peak - equity) / peak : 0;
    if (dd > maxDrawdown) maxDrawdown = dd;
  }
  let distinctMints = 0;
  let roundTripMints = 0;
  for (const [mint, bought] of coinBuyLamports) {
    if (!coinSold.has(mint)) continue;
    distinctMints += 1;
    if (bought >= 10_000_000n) roundTripMints += 1;
  }
  const topCoins = [...coinPnl.entries()]
    .sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : 0))
    .slice(0, 3)
    .map(([mint, pnl]) => ({ mint, pnlLamports: pnl.toString() }));
  const filledBuys = fillsOut.filter((l) => JSON.parse(l).side === 'buy' && JSON.parse(l).status === 'filled').length;
  const filledSells = fillsOut.filter((l) => JSON.parse(l).side === 'sell' && JSON.parse(l).status === 'filled').length;
  const rejectedCount = fillsOut.filter((l) => JSON.parse(l).status === 'rejected').length;
  const failedCount = fillsOut.filter((l) => JSON.parse(l).status === 'failed').length;

  const result: ReplayResult = {
    batches,
    fills: fillsOut.length,
    buys: filledBuys,
    sells: filledSells,
    rejected: rejectedCount,
    failed: failedCount,
    distinctMints,
    roundTripMints,
    netPnlLamports: (cash - CAPITAL_LAMPORTS).toString(),
    finalCashLamports: cash.toString(),
    maxDrawdown,
    topCoins,
    actionLogSha256: actionsHash.digest('hex'),
  };

  if (options.outPrefix !== undefined) {
    mkdirSync(dirname(options.outPrefix), { recursive: true });
    writeFileSync(`${options.outPrefix}.fills.jsonl`, `${fillsOut.join('\n')}\n`);
    writeFileSync(`${options.outPrefix}.equity.jsonl`, `${equityOut.join('\n')}\n`);
    writeFileSync(`${options.outPrefix}.summary.json`, JSON.stringify(result, null, 2));
  }

  return result;
}

// ---------------------------------------------------------------------------
// Child-process decide factory (drives the real bot: node main.ts)
// ---------------------------------------------------------------------------

class LineReader {
  private buf = '';
  private queued: string[] = [];
  private waiters: { resolve: (line: string) => void; reject: (err: Error) => void }[] = [];
  private failure: Error | null = null;

  constructor(stream: NodeJS.ReadableStream, onError: (err: Error) => void) {
    stream.on('data', (chunk: Buffer | string) => this.push(chunk.toString('utf8')));
    stream.on('error', onError);
  }

  push(text: string): void {
    this.buf += text;
    let idx = this.buf.indexOf('\n');
    while (idx >= 0) {
      const line = this.buf.slice(0, idx);
      this.buf = this.buf.slice(idx + 1);
      const waiter = this.waiters.shift();
      if (waiter !== undefined) waiter.resolve(line);
      else this.queued.push(line);
      idx = this.buf.indexOf('\n');
    }
  }

  fail(err: Error): void {
    this.failure = err;
    for (const waiter of this.waiters.splice(0)) waiter.reject(err);
  }

  next(): Promise<string> {
    if (this.failure !== null) return Promise.reject(this.failure);
    const line = this.queued.shift();
    if (line !== undefined) return Promise.resolve(line);
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }
}

function childFactory(botDir: string, actionsPath: string): DecideFactory {
  return async (hello: Hello): Promise<DecideHandle> => {
    const child: ChildProcessWithoutNullStreams = spawn('node', ['main.ts'], {
      cwd: botDir,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const reader = new LineReader(child.stdout, (err) => {
      throw err;
    });
    child.stderr.on('data', (chunk: Buffer) => {
      process.stderr.write(`[bot] ${chunk.toString('utf8')}`);
    });
    let exitError: Error | null = null;
    const exitPromise = new Promise<number | null>((resolve) => {
      child.on('exit', (code) => resolve(code));
    });
    child.on('error', (err) => {
      exitError = err;
    });
    mkdirSync(dirname(actionsPath), { recursive: true });
    writeFileSync(actionsPath, '');
    child.stdin.write(`${JSON.stringify(hello)}\n`);
    let lastSeq = -1;
    return {
      async decide(batch: Batch): Promise<readonly OrderInput[]> {
        lastSeq = batch.seq;
        child.stdin.write(`${JSON.stringify(batch)}\n`);
        const line = await Promise.race([
          reader.next(),
          exitPromise.then((code) => {
            throw new Error(`bot exited with code ${code} while awaiting the reply to batch ${batch.seq}`);
          }),
        ]);
        appendFileSync(actionsPath, `${line}\n`);
        const reply = JSON.parse(line) as { type: string; seq: number; orders: Order[] };
        if (reply.type !== 'reply' || reply.seq !== batch.seq) {
          throw new Error(`batch ${batch.seq}: bad reply ${line.slice(0, 200)}`);
        }
        if (exitError !== null) throw exitError;
        return reply.orders;
      },
      async finish(account: Account): Promise<void> {
        child.stdin.write(
          `${JSON.stringify({ type: 'done', seq: lastSeq + 1, reason: 'end_of_data', account })}\n`,
        );
        child.stdin.end();
        const code = await exitPromise;
        if (code !== 0) throw new Error(`bot exited with code ${code}`);
      },
    };
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv: string[]): { kit: string; bot: string; out: string } {
  const here = dirname(fileURLToPath(import.meta.url));
  const args = { kit: resolve(here, '..', '..', 'kit'), bot: resolve(here, '..'), out: resolve(here, 'out', 'sim') };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--kit' && argv[i + 1] !== undefined) args.kit = resolve(argv[++i]);
    else if (argv[i] === '--bot' && argv[i + 1] !== undefined) args.bot = resolve(argv[++i]);
    else if (argv[i] === '--out' && argv[i + 1] !== undefined) args.out = resolve(argv[++i]);
  }
  return args;
}

async function main(): Promise<void> {
  const { kit, bot, out } = parseArgs(process.argv.slice(2));
  const results: ReplayResult[] = [];
  for (let run = 1; run <= 2; run++) {
    const prefix = `${out}.run${run}`;
    const result = await runReplay({
      kitDir: kit,
      makeDecide: childFactory(bot, `${prefix}.actions.log`),
      outPrefix: prefix,
      label: `run${run}`,
    });
    results.push(result);
    const pnlSol = Number(result.netPnlLamports) / Number(LAMPORTS_PER_SOL);
    console.log(
      `run ${run}: batches=${result.batches} fills=${result.fills} ` +
        `(buys ${result.buys}, sells ${result.sells}, rejected ${result.rejected}, failed ${result.failed}) ` +
        `distinct_mints=${result.distinctMints} round_trips>=0.01SOL=${result.roundTripMints} ` +
        `net_pnl=${pnlSol.toFixed(6)} SOL max_drawdown=${(result.maxDrawdown * 100).toFixed(2)}% ` +
        `actions_sha256=${result.actionLogSha256}`,
    );
  }
  const [first, second] = results;
  const deterministic = first.actionLogSha256 === second.actionLogSha256;
  console.log(
    `determinism: ${deterministic ? 'PASS' : 'FAIL'} ` +
      `(run1 ${first.actionLogSha256} vs run2 ${second.actionLogSha256})`,
  );
  const guardrails =
    first.roundTripMints >= 20 && first.maxDrawdown <= 0.5;
  console.log(
    `guardrails: ${guardrails ? 'PASS' : 'FAIL'} ` +
      `(round-trip mints ${first.roundTripMints} >= 20, max drawdown ${(first.maxDrawdown * 100).toFixed(2)}% <= 50%)`,
  );
  writeFileSync(
    `${out}.summary.json`,
    JSON.stringify({ runs: results, deterministic, guardrails }, null, 2),
  );
  if (!deterministic) process.exitCode = 1;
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
