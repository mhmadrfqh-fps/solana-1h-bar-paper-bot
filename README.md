# Solana 1H Bar Paper Bot

[![make.fun competition](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-e74995a9)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/mhmadrfqh-fps/solana-1h-bar-paper-bot/rank.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-e74995a9)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/mhmadrfqh-fps/solana-1h-bar-paper-bot/reward.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-e74995a9)

A deterministic paper-trading bot for the [make.fun](https://make.fun)
Solana 1H Bar Paper Sprint, speaking the `agent-fun/bars-replay/v1`
hello/batch/orders protocol from `main.ts` (Node 22, no dependencies).

## Strategy

- Cross-sectional momentum: each symbol (FARTCOIN, JITOSOL, POPCAT, RAY,
  SOL, WETH, WIF) is scored on volatility-normalised multi-horizon log
  returns (2h–32h), with a small penalty for chasing one-bar spikes.
- Capital rotates into the strongest four symbols, softmax-weighted and
  capped at 24% of equity each.
- Total exposure scales with the market regime: near-full when the median
  symbol trends up, down to a small defensive stake when the whole board
  falls, so down windows are mostly sat out in cash.
- Rebalancing only when a weight drifts past a band, keeping turnover and
  fee/slippage drag low; order size is capped against pool depth to limit
  price impact.
- Risk brakes: a stop-loss on holdings deep underwater without momentum,
  and exposure halving after a 10% drawdown from peak equity.

Paper money only; no real funds are traded.
