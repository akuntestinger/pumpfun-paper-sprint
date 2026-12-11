// strategy.ts — Pump.fun Paper Sprint: broad lottery + ruthless exits (Approach B).
//
// The bot reads the market as it unfolds through the agent-fun/replay/v2
// protocol: a `hello` line, then one `batch` per slot, then `done`. Every
// batch it answers with exactly one reply carrying its `orders`, echoing the
// batch's `seq`. Orders decided on the batch for slot s fill at slot s + 2
// (the harness latency), so every decision uses only the marks and events
// the bot has actually seen — never a price it hopes for.
//
// LOCKED STRATEGY (do not tune these constants; they are the entry):
//   * Buy nearly every new coin ONCE at exactly 0.01 SOL (10,000,000
//     lamports) as soon as the 1%-of-real-reserve size cap allows it.
//     A buy may spend at most 97% of the size cap, so a coin only becomes
//     buyable once its real SOL reserve is >= ~1.031 SOL — a free, mild
//     quality filter: coins that never attract ~1 SOL of real buying are
//     never bought.
//   * Exit the WHOLE position at +8% take-profit, -8% stop-loss, or a
//     30-slot max hold, whichever comes first. Exits are fee-aware: the
//     estimated net proceeds of the sell (curve output minus the protocol
//     95 bps + creator 30 bps fallbacks and the base + priority tx fees)
//     must be positive, or the sell is skipped.
//   * Hard caps: at most 5 open positions, at most 16 orders per reply.
//   * Deterministic: bigint lamports throughout, no clock, no randomness,
//     no environment, no network, no floating-point price math in any
//     decision. Two executions must produce byte-identical action logs.
//
// Honest framing (see BRAIN.md): dev-net PnL for this strategy is about
// -0.508 SOL. It is a free lottery ticket on the fresh 6h final, NOT a
// positive-expectancy play. The +8% take-profit truncates the right tail
// that could pay for the bleed, and the -8% stop costs ~12.5% net per
// loser against ~+3.3% net per winner, so it needs a ~79% win rate to
// break even — no pump.fun strategy wins 79% of trades. It wins only if
// the fresh window's variance lands in its favour.

import {
  BPS,
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------------------
// Locked configuration
// ---------------------------------------------------------------------------

export interface StrategyConfig {
  /** SOL spent per buy, in lamports. Locked: 0.01 SOL. */
  stakeLamports: bigint;
  /** Take-profit, in basis points of the entry price. Locked: 800 = +8%. */
  takeProfitBps: bigint;
  /** Stop-loss, in basis points of the entry price. Locked: 800 = -8%. */
  stopLossBps: bigint;
  /** Max slots to hold a position before a forced full exit. Locked: 30. */
  maxHoldSlots: number;
  /** Max open positions (harness cap). Locked: 5. */
  maxOpenPositions: number;
  /** Max orders in one reply (harness cap). Locked: 16. */
  maxOrdersPerBatch: number;
  /** A buy may spend at most this share (bps) of the size cap. Locked: 9700 = 97%. */
  sizeCapUseBps: bigint;
  /** Slippage tolerance on every order, in bps. Locked: 500 = 5%. */
  maxSlippageBps: number;
}

/** The locked constants for this entry. The sweep tool may vary them for
 *  diagnostics only; the shipped bot always uses exactly these. */
export const LOCKED_CONFIG: StrategyConfig = {
  stakeLamports: LAMPORTS_PER_SOL / 100n, // 0.01 SOL = 10,000,000 lamports
  takeProfitBps: 800n, // +8%
  stopLossBps: 800n, // -8%
  maxHoldSlots: 30,
  maxOpenPositions: 5,
  maxOrdersPerBatch: 16,
  sizeCapUseBps: 9700n, // 97% of the 1%-of-real-reserve cap
  maxSlippageBps: 500, // 5%
};

// ---------------------------------------------------------------------------
// Bigint price helpers (no floats anywhere in decisions)
// ---------------------------------------------------------------------------

/** True when price (vq / vt) is >= refPrice * (10000 + bps) / 10000. */
function priceAtLeastBps(
  vq: bigint,
  vt: bigint,
  refVq: bigint,
  refVt: bigint,
  bps: bigint,
): boolean {
  // vq/vt >= refVq/refVt * (10000+bps)/10000
  // <=> vq * refVt * 10000 >= vt * refVq * (10000 + bps)
  return vq * refVt * BPS >= vt * refVq * (BPS + bps);
}

/** True when price (vq / vt) is <= refPrice * (10000 - bps) / 10000. */
function priceAtMostBps(
  vq: bigint,
  vt: bigint,
  refVq: bigint,
  refVt: bigint,
  bps: bigint,
): boolean {
  // vq/vt <= refVq/refVt * (10000-bps)/10000
  // <=> vq * refVt * 10000 <= vt * refVq * (10000 - bps)
  return vq * refVt * BPS <= vt * refVq * (BPS - bps);
}

/** Tokens a buy of `quoteNet` lamports (net of curve fees) receives on a
 *  constant-product curve with virtual reserves (vs, vt). */
function curveBuyTokens(vs: bigint, vt: bigint, quoteNet: bigint): bigint {
  if (vs <= 0n || vt <= 0n || quoteNet <= 0n) return 0n;
  // vt - vs*vt/(vs+quoteNet)
  return vt - (vs * vt) / (vs + quoteNet);
}

/** Quote lamports a sell of `tokens` receives (gross, before curve fees) on
 *  a constant-product curve with virtual reserves (vs, vt). */
function curveSellQuote(vs: bigint, vt: bigint, tokens: bigint): bigint {
  if (vs <= 0n || vt <= 0n || tokens <= 0n) return 0n;
  // vs - vs*vt/(vt+tokens) = vs*tokens/(vt+tokens)
  return (vs * tokens) / (vt + tokens);
}

// ---------------------------------------------------------------------------
// Strategy
// ---------------------------------------------------------------------------

/** What the bot remembers about one open position. */
interface EntryRecord {
  /** Slot the buy fill resolved at (max-hold counts from here). */
  entrySlot: number;
  /** Entry price as a rational: costNum / costDen lamports per token. */
  costNum: bigint;
  costDen: bigint;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

/** Build the strategy. `config` defaults to the locked constants; pass
 *  overrides only from the diagnostic sweep tool, never from the bot. */
export function createStrategy(config: StrategyConfig = LOCKED_CONFIG): Strategy {
  // Mints this run has already bought once (buy every coin at most once).
  const boughtOnce = new Set<string>();
  // Open positions' entry records, by mint. Pruned whenever the harness
  // account no longer holds the mint.
  const entries = new Map<string, EntryRecord>();

  /** Curve-fee bps for one leg, from the hello fallbacks (95 + 30 = 125). */
  function feeBps(state: BotState): bigint {
    return BigInt(state.hello.fees.protocol_bps_fallback) + BigInt(state.hello.fees.creator_bps_fallback);
  }

  /** Base + priority tx fee for one order, from hello. */
  function txFee(state: BotState): bigint {
    return BigInt(state.hello.fees.base_fee_lamports) + BigInt(state.hello.fees.priority_fee_lamports);
  }

  /** Estimated net lamports received for selling `tokens` on this curve
   *  now (gross curve output minus curve fees minus tx fee). <= 0 means
   *  the sale would not even cover its own fees. */
  function netSellProceeds(state: BotState, mint: string, tokens: bigint): bigint {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) return 0n;
    const gross = curveSellQuote(curve.virtual_quote_reserves, curve.virtual_token_reserves, tokens);
    if (gross <= 0n) return 0n;
    const curveFee = (gross * feeBps(state)) / BPS;
    return gross - curveFee - txFee(state);
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    // --- 1. Fold this batch's fills into the entry book. -----------------
    // A filled buy records the entry price (total SOL spent, fees included,
    // per token received). A filled sell, or any harness close (a fill whose
    // client_id starts with `_`, e.g. `_complete_`, `_flatten_`,
    // `_writeoff_`), closes the entry. A rejected or failed order changes
    // nothing: the position, if any, stays as it was.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        const tokens = BigInt(fill.token_amount);
        if (tokens > 0n) {
          entries.set(fill.mint, {
            entrySlot: fill.slot,
            costNum: BigInt(fill.quote_lamports) + BigInt(fill.tx_fee_lamports),
            costDen: tokens,
          });
        }
      } else {
        entries.delete(fill.mint);
      }
    }
    // Prune entries the harness account no longer holds (closed by the
    // harness, e.g. on a CompleteEvent, without a fill we saw).
    for (const mint of [...entries.keys()]) {
      if (!state.positions.has(mint)) entries.delete(mint);
    }

    const orders: OrderInput[] = [];
    // Cash the bot may still commit, net of orders already in flight.
    // Every planned order also pays one tx fee, so track it locally.
    let plannedCash = state.freeCashLamports();
    const fee = txFee(state);
    // Positions committed by this reply's own planned buys (not yet in
    // state.pending, so state.committedPositionCount() cannot see them).
    let plannedBuys = 0;
    // Mints with a sell already in flight: do not send a second sell for
    // the same tokens (it would only be rejected insufficient_tokens once
    // the first one fills). If the in-flight sell fails, its fill clears
    // the pending order and the next batch retries the exit.
    const sellPending = new Set<string>();
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'sell') sellPending.add(pending.order.mint);
    }

    const canAddOrder = (): boolean => orders.length < config.maxOrdersPerBatch;

    // --- 2. Exits first: free the position cap for this batch's buys. ---
    // For each held position, sell the WHOLE position when the mark price
    // has moved +8% (take-profit), -8% (stop-loss), or the position has
    // been held 30 slots (max hold). The sell is fee-aware: it is only
    // sent when the estimated net proceeds are positive.
    for (const [mint, holding] of state.positions) {
      if (!canAddOrder()) break;
      if (sellPending.has(mint)) continue;
      // The entry price normally comes from the buy fill. If a position is
      // in the harness account with no entry record (its fill was never
      // seen), fall back to the account's own cost basis — cost_lamports
      // per token — with the max-hold clock starting now, rather than
      // leaving the position unmanaged. Never trust local state over the
      // harness's account snapshot.
      const entry =
        entries.get(mint) ??
        {
          entrySlot: state.slot,
          costNum: holding.cost_lamports,
          costDen: holding.token_amount,
        };
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (curve.virtual_token_reserves <= 0n || curve.virtual_quote_reserves <= 0n) continue;
      const atTakeProfit = priceAtLeastBps(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
        entry.costNum,
        entry.costDen,
        config.takeProfitBps,
      );
      const atStopLoss = priceAtMostBps(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
        entry.costNum,
        entry.costDen,
        config.stopLossBps,
      );
      const atMaxHold = state.slot - entry.entrySlot >= config.maxHoldSlots;
      if (!atTakeProfit && !atStopLoss && !atMaxHold) continue;
      // Fee-aware exit: never sell into proceeds that do not cover the
      // sale's own fees.
      if (netSellProceeds(state, mint, holding.token_amount) <= 0n) continue;
      if (plannedCash - fee < 0n) continue;
      plannedCash -= fee;
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: config.maxSlippageBps,
      });
    }

    // --- 3. Entries: buy nearly every new coin once, as soon as the -----
    // ---    size cap allows it. ------------------------------------------
    // Scan the mints this batch touched first (a coin can only cross the
    // size-cap threshold on a slot where it traded, so scanning the batch's
    // own events catches every newly buyable coin without a full-curve
    // scan on every slot). A buy is sent only when:
    //   * the mint is not complete, not held, has no buy in flight, and
    //     was never bought before in this run;
    //   * the 0.01 SOL stake is at most 97% of the size cap
    //     (state.maxBuyLamports), i.e. real reserves >= ~1.031 SOL;
    //   * a position slot is free (<= 5 open positions, counting this
    //     reply's own planned buys);
    //   * free cash covers the stake plus one tx fee.
    const seenThisBatch: string[] = [];
    for (const event of batch.events) {
      if (!seenThisBatch.includes(event.mint)) seenThisBatch.push(event.mint);
    }
    for (const mint of seenThisBatch) {
      if (!canAddOrder()) break;
      if (boughtOnce.has(mint)) continue;
      if (state.positions.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      // Skip a mint with a buy already in flight for it.
      let buyPending = false;
      for (const pending of state.pending.values()) {
        if (pending.order.side === 'buy' && pending.order.mint === mint) {
          buyPending = true;
          break;
        }
      }
      if (buyPending) continue;
      // Size-cap check: stake <= 97% of maxBuyLamports.
      const cap = state.maxBuyLamports(mint);
      if (cap * config.sizeCapUseBps < config.stakeLamports * BPS) continue;
      // Position-cap check, counting this reply's planned buys.
      if (state.committedPositionCount() + plannedBuys >= config.maxOpenPositions) break;
      // Cash check: stake plus one tx fee must be free.
      if (plannedCash - config.stakeLamports - fee < 0n) break;
      plannedCash -= config.stakeLamports + fee;
      plannedBuys += 1;
      boughtOnce.add(mint);
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: config.stakeLamports,
        max_slippage_bps: config.maxSlippageBps,
      });
    }

    return orders;
  }

  return { onBatch };
}
