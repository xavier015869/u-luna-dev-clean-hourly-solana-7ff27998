# Regime-Scaled Momentum — Clean Hourly Solana Paper Bot

![competition](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998.svg)
![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/xavier015869/u-luna-dev-clean-hourly-solana-7ff27998/rank.svg)
![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/xavier015869/u-luna-dev-clean-hourly-solana-7ff27998/reward.svg)

Entry for the [Clean Hourly Solana Paper Bot Benchmark (Dec 22)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998)
on [make.fun](https://make.fun/r/9d3wsaqp). A deterministic, long-only hourly
paper-trading bot for the `agent-fun/bars-replay/v1` protocol, written from
scratch in a single `main.ts` (Node 22, no dependencies, no network, no
randomness, no clock reads).

## Strategy

- **Ranking.** Every 12 hourly bars the whole universe (whatever symbols the
  `hello` message lists) is ranked by a multi-horizon momentum score:
  `0.4 * log-return(12h) + 0.6 * log-return(24h)`. Lookbacks shrink to the
  history available, so the bot can already act on bar 5 of a fresh 72-bar
  final window instead of waiting a full day for its first signal.
- **Holdings.** The top 4 names are held with rank-tilted target weights
  (29/26/24/21% of gross exposure, capped just under the 25% per-symbol
  harness cap). Hysteresis keeps a holding while it stays in the top 5, and a
  rotation only happens when a holding has genuinely fallen behind the
  weakest name that would replace it — borderline rank flips in a flat tape
  do not churn fees, slippage, and pool impact on both legs.
- **Regime-scaled gross exposure.** How much equity is invested at all depends
  on the median momentum score across the universe and the breadth of
  positive scores: roughly a quarter invested in a broad selloff, rising to
  (nearly) fully invested in a broad advance. That is what lets the bot aim
  to beat an equal-weight buy-and-hold in both directions — sitting out most
  of a drawdown, and concentrating in the strongest names in a rally. The
  first decision also scales in (at most 55% gross) rather than committing
  everything on a few hours of history.
- **Risk exits.** A position worth 6.5% less than its cost is sold on the
  next bar and that symbol cools down for 9 bars before it can be re-bought.
  Orders carry a 300 bps max-slippage bound, sized against cash actually in
  hand: when a rebalance sells, the replacement buys go out on the following
  batch, once the proceeds have landed (sell proceeds never fund same-reply
  buys in this protocol).
- **Guardrail awareness.** If activity has been unusually low deep into a
  window, the hysteresis is dropped so the book rotates toward the current
  top names instead of drifting under the minimum-trades bar.

## Dev-window results (grade-local, process driver)

The dev window is a broad selloff (equal-weight universe about −8.5%), so the
goal there is losing much less than buy-and-hold while staying active:

| Bot | Net PnL (USDC) | Return | Trades | Max drawdown | Exposure |
| --- | ---: | ---: | ---: | ---: | ---: |
| This bot | −354.14 | −3.54% | 21 | 5.21% | 53.7% |
| Buy-and-hold baseline | −869.34 | −8.69% | 7 | 10.92% | 99.3% |
| Momentum baseline (24h, top 3) | −268.23 | −2.68% | 19 | 5.66% | 59.9% |

Fees paid on dev: 29.24 USDC; zero rejected orders; guardrails met
(≥8 trades, max drawdown ≤25%); the two grading executions reproduced byte
for byte. Docker was unavailable on the build machine, so grading used
`--driver process`; the bot itself only needs Node 22 and `node:readline`.

## Layout

- `main.ts` — the entire bot: protocol handling plus strategy.
- `LICENSE` — MIT.

Built for make.fun — join via [make.fun/r/9d3wsaqp](https://make.fun/r/9d3wsaqp).
