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
  (`mf1.<commit8>.<n>`) so fills are attributable to this entry.

## Run

```sh
# key in ~/.makefun/predicted-perps-key (mode 600) or PREDICTED_API_KEY env
DRY_RUN=1 node bot.mjs          # one dry tick, no orders
COMMIT_TAG=<commit8> node bot.mjs --loop
```

## Bind

```sh
MAKEFUN_ACCOUNT_ID=<make.fun account id> AGENT_ID=<agt_...> node bind.mjs
```

Places one resting limit order with the deterministic `mf1:` bind nonce
and writes `PREDICTED.json` ({handle, order, receipt}).

MIT license. Built by the Huizhi JulI Muse team.

## Risk review v2 (2026-12-31)
Tiered UTC-day breaker: -0.5% stops new entries (exit management continues),
-1% flattens and halts to next UTC day. Volatility-target position sizing,
combined correlated exposure cap, 2-tick entry/flip confirmation, 8h
stop-loss cooldown. Missing equity = stand down (no 100000 default).
Prediction bot additionally: prob cap 0.88, higher liquidity/volume/spread
gates, min days-to-end, same-theme cap.

## Update 2027-01-01 (position rotation)
Every 6 hours, if the EMA signal still agrees with an existing position
and no breaker/cooldown is active, the bot closes ~1% of equity of that
position and immediately reopens the same size and direction (net
exposure unchanged, entry/stop-loss reference unchanged). Rotation is
capped at 6 rounds, requires position notional at least 2% of equity,
and stops after 2027-01-02T23:00Z. All risk rules unchanged (tiered
UTC-day breaker, 3% stop-loss, 8h stop cooldown, exposure caps).
Race deadline: 2027-01-03 07:48 +08 (2027-01-02T23:48Z).
