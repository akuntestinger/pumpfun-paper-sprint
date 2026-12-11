// main.ts — entrypoint for the Pump.fun Paper Sprint bot.
//
// Speaks agent-fun/replay/v2 on stdin/stdout through the kit SDK
// (vendor/makefun-bot.ts): the harness sends `hello`, then one `batch` per
// slot, then `done`; the bot answers each batch with exactly one reply
// carrying its `orders`, echoing the batch's `seq`. All trading decisions
// live in strategy.ts (broad lottery + ruthless exits, locked constants).
// Deterministic by construction: bigint lamports, no clock, no randomness,
// no environment, no network. Diagnostics go to stderr only — stdout
// carries replies and nothing else.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

const strategy = createStrategy();

await runBot({
  onHello(state) {
    // Runs once, after `hello` and before the first batch. Nothing to
    // decide yet — just note the run's parameters on stderr (stdout
    // carries replies only, so it stays clean for the harness).
    console.error(
      `hello: capital=${state.hello.capital.lamports} lamports ` +
        `max_positions=${state.hello.caps.max_open_positions} ` +
        `max_orders_per_batch=${state.hello.caps.max_orders_per_batch} ` +
        `latency_slots=${state.hello.latency_slots}`,
    );
  },
  onBatch(state, batch) {
    // One reply per batch: the orders decided on this slot.
    return strategy.onBatch(state, batch);
  },
  onDone(state, done) {
    // Runs once, after the final account (positions already flattened).
    console.error(
      `done: reason=${done.reason} batches=${state.seq + 1} ` +
        `final_cash=${state.cash} lamports ` +
        `open_positions=${state.positions.size}`,
    );
  },
});
