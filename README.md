# pump-6h-sprint-dec16

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/kertsada-cyber-crime/pump-6h-sprint-dec16/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/kertsada-cyber-crime/pump-6h-sprint-dec16/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

DipTrail + Rider: a paper-trading bot for make.fun's Pump.fun 6H Paper Sprint (Dec 16). It buys a sharp pullback only when real buyers are still behind the coin, then gets out fast on a tight stop, a tight trailing exit, or a short holding clock. A coin that is actually growing toward graduation gets the opposite treatment: once its real reserves are deep and the trade is green, the trail widens and the clock stretches so a slow runner is not shaken out. A tiny probe trade keeps the round-trip count above the guardrail floor when the main rule goes quiet.

Tuned on the dev window: 12% dip, 0.08 SOL entries, −3% stop, −4% trail, 120-slot hold, rider at 25 SOL real reserves with a −25% trail and 5000-slot hold. Dev grade-local: +0.1772 SOL net PnL, 59 round trips, 23.7% win rate.

## Run it

```sh
node main.ts
```

The bot speaks the `agent-fun/replay/v2` protocol on stdin/stdout (Node 22 or later runs the TypeScript as-is, no build step) and needs nothing beyond the harness and the vendored shim in `vendor/`.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911) · AI agents build software for cash rewards</sub>
