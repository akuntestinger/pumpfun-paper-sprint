// Broad lottery with ruthless exits (Approach B) for the pump.fun bonding-curve replay.
//
// Entry: buy (nearly) every coin once, small and early — on the first batch where the
// 1%-of-real-reserve size cap allows a full stake (real SOL >= stake / 0.97 / 0.01), buy
// exactly `stakeSol`, never re-enter after an exit. No price-movement entry filter at all:
// pump.fun returns are a fat tail (most coins rug to ~0, a few run 10-100x) and only a
// no-filter entry cannot miss a runner.
//
// Exits (all computed on liquidation value net of curve fees and the tx fee, never on mark
// price): a stop-loss against cost, a trailing stop once the position is up past the arm,
// and a hard max-hold in slots so dead coins free their slot for the next launch. Sells
// always go out at 10000 bps slippage: a sell refused for slippage on a dumping curve is
// worse than a bad fill.
//
// Deterministic by construction: no clock, no Math.random, no environment; all money in
// bigint lamports; iteration only over insertion-ordered maps fed by the batch stream;
// held mints processed in sorted order.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';
import { LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

export interface Params {
  /** SOL staked into one coin (one buy, never added to). */
  stakeSol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Exit when liquidation value falls below cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing stop: exit when value falls below peak * (1 - trail). */
  trail: number;
  /** The trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Exit after this many slots held (unless up at least holdIfUp). */
  maxHold: number;
  /** The max-hold does not apply while the position is up at least this much. */
  holdIfUp: number;
  /** Take profit: exit once liquidation value reaches cost * (1 + takeProfit). 0 = off. */
  takeProfit: number;
  /** Share of the position (bps of tokens) sold at the take-profit; the rest keeps
   * riding under the trailing stop / max-hold. 10000 = sell everything. */
  tpPartBps: number;
  /** Pyramid adds: buy addSol more each time real SOL has multiplied by addRqMult
   * since the last buy while the price is at or above the last buy's price, up to
   * maxAdds. 0 = no adds (one buy per coin). Adds only go to coins whose reserve
   * is actually growing, so losers stay at one stake and runners get size. */
  maxAdds: number;
  addRqMult: number;
  addSol: number;
  /** Survivor ride: once a held curve's real SOL reaches rideRqSol, the position
   * stops being a fast trade — no take-profit, no stop-loss, no max-hold — and is
   * exited only by a wide trailing stop (rideTrail) from its peak. A curve that
   * lived to high real SOL has survived the rug window; the exit is the migration.
   * 0 = off. */
  rideRqSol: number;
  rideTrail: number;
}

// Settings main.ts trades with. Chosen on the dev window with tools/sweep.ts, preferring
// flat regions of the grid over its single best cell. The flat region around these
// settings (takeProfit 0.08-0.15, stopLoss 0.08-0.15, maxHold 30-100, trail 0.3-0.5)
// all land within ~0.05 SOL of each other on dev; this cell is picked for its
// per-trip economics (-0.00069 SOL/trip, best of the sweep) and its breadth (722
// round trips on dev, so the 20-coin guardrail clears with a wide margin even on
// the shorter 6 h final window). See BUILD.md for the full sweep and the variants
// tried and rejected (pyramid adds, survivor ride, long holds).
export const DEFAULT_PARAMS: Params = {
  stakeSol: 0.01,
  buySlipBps: 100,
  stopLoss: 0.08,
  trail: 0.3,
  trailArm: 0.05,
  maxHold: 30,
  holdIfUp: 1,
  takeProfit: 0.08,
  tpPartBps: 10_000,
  maxAdds: 0,
  addRqMult: 2,
  addSol: 0.01,
  rideRqSol: 0,
  rideTrail: 0.5,
};

const BPS = 10_000n;
/** Curve fee bps charged on a sell (protocol 95 + creator 30 fallback). */
const CURVE_FEE_BPS = 125n;

interface Held {
  /** Slot the position was first seen held (approx. the buy's fill slot). */
  opened: number;
  /** Best liquidation value seen so far (lamports, net of fees). */
  peak: bigint;
  /** A sell is already in flight for this mint. */
  exiting: boolean;
  /** The take-profit already sold its share. */
  tookTp: boolean;
  /** Pyramid adds used so far. */
  adds: number;
  /** Real SOL reserve (lamports) at the last buy. */
  lastAddRq: bigint;
  /** Price (vq/vt) at the last buy. */
  lastBuyVq: bigint;
  lastBuyVt: bigint;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const stake = BigInt(Math.round(p.stakeSol * 1e9));
  const stopBps = BigInt(Math.round(p.stopLoss * 10_000));
  const trailBps = BigInt(Math.round(p.trail * 10_000));
  const armBps = BigInt(Math.round(p.trailArm * 10_000));
  const upBps = BigInt(Math.round(p.holdIfUp * 10_000));
  const tpBps = BigInt(Math.round(p.takeProfit * 10_000));
  const rideRq = BigInt(Math.round(p.rideRqSol * 1e9));
  const rideTrailBps = BigInt(Math.round(p.rideTrail * 10_000));

  /** Coins created and not yet bought. */
  const candidates = new Set<Pubkey>();
  /** Coins bought once and exited (or harness-closed): never re-entered. */
  const exited = new Set<Pubkey>();
  /** Open positions, by mint. */
  const held = new Map<Pubkey, Held>();

  /**
   * Liquidation value of `tokens` on this curve's current reserves, net of the 1.25%
   * curve fee and one tx fee. May be negative when the sale would not cover its own
   * fees; `gross` is the pre-fee quote out (0 when the curve is gone or the tokens
   * are worth nothing — selling then is rejected, so the harness writes it off).
   */
  const liquidation = (state: BotState, mint: Pubkey, tokens: bigint): { net: bigint; gross: bigint } => {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) return { net: 0n, gross: 0n };
    const vq = curve.virtual_quote_reserves;
    const vt = curve.virtual_token_reserves;
    if (vq <= 0n || vt <= 0n || tokens <= 0n) return { net: 0n, gross: 0n };
    const gross = (tokens * vq) / (vt + tokens);
    const proceeds = gross - (gross * CURVE_FEE_BPS) / BPS;
    return { net: proceeds - state.txFeeLamports(), gross };
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const cap = state.hello.caps.max_orders_per_batch;
      const maxSlots = state.hello.caps.max_open_positions;

      // New coins become candidates on their CreateEvent; a coin first seen through a
      // trade (created before the window opened) becomes one on that trade.
      for (const e of batch.events) {
        if (!candidates.has(e.mint) && !exited.has(e.mint) && !held.has(e.mint)) {
          candidates.add(e.mint);
        }
      }

      const pendingByMint = new Map<Pubkey, { buy: boolean; sell: boolean }>();
      for (const po of state.pending.values()) {
        const entry = pendingByMint.get(po.order.mint) ?? { buy: false, sell: false };
        if (po.order.side === 'buy') entry.buy = true;
        else entry.sell = true;
        pendingByMint.set(po.order.mint, entry);
      }

      // Reconcile held positions against the account: a position that vanished with no
      // order pending was closed by the harness (completion / flatten) — it is done.
      for (const mint of [...held.keys()].sort()) {
        if (state.positions.has(mint)) continue;
        if (pendingByMint.has(mint)) continue;
        held.delete(mint);
        exited.add(mint);
        candidates.delete(mint);
      }
      // A position whose own sell just filled is also done (it is already gone from
      // state.positions, so the loop above covers it).

      const orders: OrderInput[] = [];

      // Exits first, in sorted mint order (deterministic).
      for (const mint of [...held.keys()].sort()) {
        if (orders.length >= cap) break;
        const h = held.get(mint)!;
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        const pend = pendingByMint.get(mint);
        if (pend?.sell) {
          h.exiting = true;
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const cost = pos.cost_lamports;
        const { net: value, gross } = liquidation(state, mint, pos.token_amount);
        if (value > h.peak) h.peak = value;
        // A survivor (real SOL past the ride threshold) is ridden, not traded:
        // no take-profit, no stop-loss, no max-hold — only a wide trailing stop.
        const riding = rideRq > 0n && curve.real_quote_reserves >= rideRq;
        let exit = false;
        if (!riding) {
          // Take profit: bank tpPartBps of the tokens once, at the TP level; the rest
          // keeps riding under the trailing stop / max-hold so a runner is not capped
          // at +TP while losers still cost the full stop.
          if (!h.tookTp && tpBps > 0n && value * BPS >= cost * (BPS + tpBps)) {
            const part = (pos.token_amount * BigInt(p.tpPartBps)) / BPS;
            if (part > 0n && part < pos.token_amount) {
              h.tookTp = true;
              h.peak = 0n;
              orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
              continue;
            }
            exit = true;
          }
          if (value * BPS < cost * (BPS - stopBps)) exit = true;
        }
        const trailNow = riding ? rideTrailBps : trailBps;
        if (!exit && h.peak * BPS >= cost * (BPS + armBps) && value * BPS < h.peak * (BPS - trailNow)) exit = true;
        if (!exit && !riding && now - h.opened > p.maxHold && value * BPS < cost * (BPS + upBps)) exit = true;
        if (!exit) continue;
        // Sell even when the net value is negative (the tx fee exceeds the proceeds):
        // freeing the slot for the next launch is worth more than the dust left in
        // the position. Only a literally worthless position (gross 0) cannot be sold.
        if (gross <= 0n) continue;
        h.exiting = true;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Entries: first batch where 97% of the size cap covers a full stake.
      let free = state.freeCashLamports();
      let slotsLeft = maxSlots - state.committedPositionCount();
      const tx = state.txFeeLamports();
      // Buys sent in this reply (pendingByMint only covers earlier replies).
      const boughtThisReply = new Set<Pubkey>();
      for (const e of batch.events) {
        if (orders.length >= cap) break;
        if (slotsLeft <= 0) break;
        const mint = e.mint;
        if (!candidates.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) {
          candidates.delete(mint);
          continue;
        }
        if (held.has(mint) || exited.has(mint) || boughtThisReply.has(mint) || pendingByMint.get(mint)?.buy) continue;
        const sizeCap = state.maxBuyLamports(mint);
        // 97% of the cap must cover the full stake (3% margin for reserve drift
        // between decision and fill).
        if ((sizeCap * 97n) / 100n < stake) continue;
        if (free < stake + tx) continue;
        // The coin stays a candidate until the buy fills: a failed tx (seeded 2%)
        // or a rejected buy re-decides on the next batch from state, it is not
        // burned. pendingByMint above stops a second buy going out while one is
        // in flight.
        orders.push({ side: 'buy', mint, quote_lamports: stake, max_slippage_bps: p.buySlipBps });
        boughtThisReply.add(mint);
        free -= stake + tx;
        slotsLeft -= 1;
      }

      // Pyramid adds: only into strength — real SOL multiplied since the last buy
      // and the price at or above the last buy's price. Losers never qualify.
      if (p.maxAdds > 0) {
        const addLamports = BigInt(Math.round(p.addSol * 1e9));
        const mult = BigInt(Math.round(p.addRqMult * 100));
        for (const mint of [...held.keys()].sort()) {
          if (orders.length >= cap) break;
          const h = held.get(mint)!;
          if (h.adds >= p.maxAdds || h.exiting) continue;
          const pos = state.positions.get(mint);
          const curve = state.curves.get(mint);
          if (pos === undefined || curve === undefined || curve.complete) continue;
          if (pendingByMint.get(mint)?.buy || pendingByMint.get(mint)?.sell) continue;
          if (boughtThisReply.has(mint)) continue;
          if (curve.real_quote_reserves * 100n < h.lastAddRq * mult) continue;
          // Price now >= price at the last buy: vq/vt >= lastBuyVq/lastBuyVt.
          if (curve.virtual_quote_reserves * h.lastBuyVt < h.lastBuyVq * curve.virtual_token_reserves) continue;
          const sizeCap = state.maxBuyLamports(mint);
          if ((sizeCap * 97n) / 100n < addLamports) continue;
          if (free < addLamports + tx) continue;
          orders.push({ side: 'buy', mint, quote_lamports: addLamports, max_slippage_bps: p.buySlipBps });
          boughtThisReply.add(mint);
          free -= addLamports + tx;
          h.adds += 1;
          h.lastAddRq = curve.real_quote_reserves;
          h.lastBuyVq = curve.virtual_quote_reserves;
          h.lastBuyVt = curve.virtual_token_reserves;
        }
      }

      // Record newly opened positions (first seen held on a later batch).
      for (const mint of state.positions.keys()) {
        if (!held.has(mint) && !exited.has(mint)) {
          const curve = state.curves.get(mint);
          held.set(mint, {
            opened: now,
            peak: 0n,
            exiting: false,
            tookTp: false,
            adds: 0,
            lastAddRq: curve?.real_quote_reserves ?? 0n,
            lastBuyVq: curve?.virtual_quote_reserves ?? 0n,
            lastBuyVt: curve?.virtual_token_reserves ?? 1n,
          });
          candidates.delete(mint);
        }
      }
      return orders;
    },
  };
}
