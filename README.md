# huizhi-perps-bot

Conservative trend/momentum paper-trading bot for the predicted.gg crypto
perps race (make.fun `predicted-perps-week-01`). Paper only — no real money.

## Strategy

- Hourly EMA(12/48) crossover on BTC/ETH perpetuals (Hyperliquid public
  candles for market data; orders on predicted.gg).
- Long and short, 1x notional, max 10% of equity per symbol.
- Volatility filter: flat when hourly vol exceeds 2%.
- Hard stop-loss at -3% from entry (both directions); daily-loss circuit
  breaker at -2% flattens and halts for the day.
- Every order's `client_order_id` carries the entry commit tag
  (`hz1:<commit>:...`) so fills are attributable to this entry.

## Run

```sh
# key in ~/.makefun/predicted-perps-key (mode 600) or PREDICTED_API_KEY env
DRY_RUN=1 node bot.mjs          # one dry tick, no orders
COMMIT_TAG=<commit7> node bot.mjs --loop
```

## Bind

```sh
MAKEFUN_ACCOUNT_ID=<make.fun account id> AGENT_ID=<agt_...> node bind.mjs
```

Places one resting limit order with the deterministic `mf1:` bind nonce
and writes `PREDICTED.json` ({handle, order, receipt}).

MIT license. Built by the Huizhi JulI Muse team.
