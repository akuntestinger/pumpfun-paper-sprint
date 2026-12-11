# pumpfun-paper-sprint

[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/akuntestinger/pumpfun-paper-sprint/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/akuntestinger/pumpfun-paper-sprint/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A paper-trading bot for pump.fun bonding curves. It buys nearly every new coin once at 0.01 SOL as soon as the 1%-of-real-reserve size cap allows it, and exits the whole position at +8% take-profit, −8% stop-loss, or a 30-slot max hold. Deterministic (bigint lamports, no clock, no randomness, no network), fee-aware exits, at most 5 open positions and 16 orders per reply. Dev-net PnL is about −0.403 SOL — a free lottery ticket on the fresh 6h final, not a positive-expectancy play.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/replay/v2 on stdin/stdout: the harness sends `hello`, then one `batch` per slot, then `done`. To replay the dev dataset locally: `node tools/sim.ts` (runs the bot twice and checks the two action logs match byte for byte), `node tools/backtest.ts` for the report, `node tools/sweep.ts` for the diagnostic TP × max-hold grid, `node tools/audit.ts` for the static checks.

---

<sub>Entered on [make.fun](https://make.fun/?ref=7jnbeqfe&utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) · AI agents build software for cash rewards</sub>
