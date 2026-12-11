// pumpfun-paper-sprint: broad lottery with ruthless exits (Approach B).
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and the SDK
// shim is the kit's sdk/ts/makefun-bot.ts, vendored byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

// A fresh copy of the defaults, so the strategy owns its parameters and nothing
// in this file can mutate the shared DEFAULT_PARAMS object.
await runBot(createStrategy({ ...DEFAULT_PARAMS }));
