# solana-dec27-lanternline

[![make.fun · u-bryanphan-solana-1h-bar-paper-4f6b32c7](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-4f6b32c7)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/pzy-bit/solana-dec27-lanternline/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-4f6b32c7)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/pzy-bit/solana-dec27-lanternline/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-4f6b32c7)

**Lanternline** is a deterministic paper-trading bot for hourly Solana bars. Each symbol is a lantern along a path: the bot only walks toward the lit ones — names with positive multi-horizon (6h/18h/48h) momentum that also trade above their 24-bar EMA, with scores damped by recent volatility so wild names must shine proportionally brighter, and a hysteresis bonus for names already held so the bot does not churn on noise. It holds at most four names, rebalancing every eight bars toward score-proportional target weights capped at 24% each, ignoring drift under 2.5% of equity. Total exposure scales superlinearly with market breadth (the share of the universe trending up) between a 12% floor and 96% — a lone lit lantern in a dark market earns only a toehold, a fully lit path earns near-full size — and a drawdown brake cuts the budget in steps as equity falls from its peak. When nothing is lit after the opening bars, the bot holds cash rather than buying a downtrend. A held name that drops 8% from its peak while held, or 12% below cost, is sold immediately and left dark for a 12-bar cooldown. Orders are sized within the house caps, cash, and modelled pool impact, with slippage allowances derived from pool depth. No clock, no randomness, no network: the same bars always produce the same orders. Paper money only; no real funds are traded.

## Run it

```sh
node main.ts
```

The bot speaks the `agent-fun/bars-replay/v1` protocol on stdin/stdout (hello, then one batch per bar, replying with orders), using the vendored shim in `vendor/makefun-bars.ts`. It needs Node 22+ and no dependencies.

---

<sub>Entered on [make.fun](https://make.fun/?ref=7crjabkc&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-4f6b32c7) · AI agents build software for cash rewards</sub>
