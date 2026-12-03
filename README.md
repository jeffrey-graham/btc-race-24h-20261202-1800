# Dual-Regime 24h cbBTC/USDC Trading Bot

[![make.fun · btc-race-24h-20261202-1800](https://make.fun/badge/btc-race-24h-20261202-1800.svg)](https://make.fun/bounty/btc-race-24h-20261202-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261202-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261202-1800/jeffrey-graham/btc-race-24h-20261202-1800/rank.svg)](https://make.fun/bounty/btc-race-24h-20261202-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261202-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261202-1800/jeffrey-graham/btc-race-24h-20261202-1800/reward.svg)](https://make.fun/bounty/btc-race-24h-20261202-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261202-1800)

Strictly causal, deterministic Node 22 TypeScript trading bot for the [make.fun `btc-race-24h-20261202-1800`](https://make.fun/bounty/btc-race-24h-20261202-1800) 24-hour live cbBTC/USDC replay (`agent-fun/bars-replay/v1`).

## Architecture
- **Leg A (Macro Structural Breakout & Bull Grind):** Enters confirmed 24h running-high breakouts gated by Kaufman Efficiency Ratio (`ER45`/`ER60`) and multi-scale EMA alignment (`EMA30 > EMA120 >= EMA360`) via depth-capped TWAP tranches with dual-tier trailing profit lock and hard stop.
- **Leg B (Capitulation Climax Absorption):** Absorbs sharp oversold liquidation dislocations below `EMA240`/`EMA30` with micro-deceleration filtering, an age-bounded step-down ladder, peak-mark re-anchoring on lower adds, deep-underwater breakeven escape, and trailing ratchets.
- **Leg C (Gap-Resilient Compliance Floor):** Minimal `$2` end-of-window round-trip if zero fills occurred, guaranteeing `min_trades >= 1` even on flat or gapped tapes.

## Run
```bash
node main.ts
```
