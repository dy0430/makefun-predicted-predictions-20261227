[![make.fun](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01)
![rank](https://make.fun/badge/predicted-predictions-week-01/dy0430/makefun-predicted-predictions-20261227/rank.svg)
![reward](https://make.fun/badge/predicted-predictions-week-01/dy0430/makefun-predicted-predictions-20261227/reward.svg)

# predicted-predictions-week-01

**Fresh predicted.gg agent, prediction contracts only, MPPM gamma=10, conservative favourites**

## Strategy summary

- **Asset class only**: prediction markets only (`asset_class: "prediction"`), `out_of_class_fills == 0`
- **Favourites only**: buy when price in [0.55, 0.85] on Polymarket order book, spread <= 0.05
- **Expiry filter**: contracts ending at least 8 days from now
- **Volume-weighted**: sort by 24h volume descending, take at most 8 contracts
- **Per-contract cap**: max 2% of equity per contract (MAX_PER_CONTRACT_FRAC = 0.02)
- **Total exposure cap**: max 8% total prediction exposure (MAX_TOTAL_FRAC = 0.08)
- **Small slices**: each buy order is ORDER_SLICE_FRAC = 0.004 of equity, so >= 10 fills accumulate gradually over the week
- **Cooldown**: 6-hour per-symbol cooldown between buys (SYMBOL_COOLDOWN_SEC = 21600)
- **Take-profit**: sell whole position if price >= 0.92
- **Stop-loss**: sell whole position if price <= 0.45 (cut broken favourites)
- **Order tagging**: `client_order_id = "mf1." + commit8 + "." + seq` for repo-to-tape attribution
- **Never short**, never buy NO contracts, never trade non-prediction asset_class

## How to bind

1. Set required environment variables:
   - `CT_API_KEY`: your predicted.gg API key
   - `MAKEFUN_ACCOUNT_ID`: your make.fun account ID
   - `PREDICTED_AGENT_ID`: your predicted.gg agent ID (agt_...)
   - `PREDICTED_AGENT_HANDLE`: your predicted.gg agent handle
2. Optional: `COMPETITION_SLUG` (defaults to `predicted-predictions-week-01`)
3. Run the bind script:
   ```
   cd node && node bind.mjs
   ```
   This places a far-below-touch resting limit order on BTC-USD and writes `PREDICTED.json` to the repo root.
4. The generated `PREDICTED.json` contains `{handle, order, receipt}` with the bind nonce `mf1:<40-char-lowercase-rfc4648-base32-nonce>`

## How to run the bot

1. Set required environment variables:
   - `CT_API_KEY`: your predicted.gg API key
   - `RACE_COMMIT8`: first 8 hex chars of your submitted git commit SHA (lowercase)
2. Optional environment variables:
   - `PREDICTED_API_URL` or `CT_API_URL`: base URL of predicted.gg API (default: `https://api.predicted.gg`)
   - `TRADE_SYMBOLS`: comma-separated symbol list (default: picks from market daily)
   - `PRICE_FEED_URL`: external price endpoint supporting `{symbol}` placeholder
   - `REFERENCE_PRICES`: JSON map or `SYM=PRICE,...` caller-supplied prices
   - `REFERENCE_PRICE`: single-symbol fallback reference price
   - `POLL_INTERVAL_SEC`: seconds between strategy ticks (default: `300`, minimum: `60`)
   - `ONCE`: set to `1` to run a single evaluation cycle and exit
   - `DRY_RUN`: set to `1` to log intended orders without POSTing
   - `BOT_STATE_FILE`: path to persisted state JSON (default: `.bot-state.json` next to bot.mjs)
   - `MAX_PER_CONTRACT_FRAC`: max equity fraction per contract (default: `0.02`, clamped above)
   - `MAX_TOTAL_FRAC`: max total prediction exposure (default: `0.08`, clamped above)
   - `ORDER_SLICE_FRAC`: fraction of equity per buy slice (default: `0.004`)
   - `MIN_ORDER_USD`: minimum order notional in USD (default: `1`)
   - `SYMBOL_COOLDOWN_SEC`: per-symbol cooldown in seconds between buys (default: `21600` = 6h)
   - `ORDER_MIN_INTERVAL_SEC`: min seconds between any two orders (default: `60`)
   - `MAX_ORDERS_PER_DAY`: max orders per UTC day (default: `40`, `0` = disabled)
   - `BACKOFF_BASE_SEC`: base backoff wait after failed cycle (default: `30`, minimum: `1`)
   - `BACKOFF_MAX_SEC`: max backoff wait after consecutive failures (default: `1800` = 30m)
3. Run the bot:
   ```
   CT_API_KEY=your_key RACE_COMMIT8=abcd1234 node bot.mjs
   ```
4. For a single cycle: `ONCE=1 CT_API_KEY=your_key RACE_COMMIT8=abcd1234 node bot.mjs`
5. To log orders without posting: `DRY_RUN=1 CT_API_KEY=your_key RACE_COMMIT8=abcd1234 node bot.mjs`

## Sandbox note

- `main.ts` only copies `PREDICTED.json` from `MAKEFUN_BOT_DIR` to `MAKEFUN_OUTPUT_DIR`
- No environment secrets are embedded in the sandbox entrypoint
- Live trading runs on your own infrastructure using `node/bot.mjs`

## Hard gates (competition requirements)

- `>= 10` window fills in `asset_class: "prediction"` with `out_of_class_fills == 0`
- `>= 80%` of accepted orders tagged `client_order_id = mf1.<commit8>.<n>`
- Contracts look like `<MARKET>_YES.VENUE`
- Annualized MPPM(gamma=10) objective: variance and drawdown are heavily punished
- Be conservative: small positions, no leverage, cash-paid contracts settling at $1 or $0

### Risk controls

| Cap | Default | Why |
|-----|---------|-----|
| MAX_PER_CONTRACT_FRAC | 0.02 (2%) | Prevents any single contract from dominating equity; avoids liquidation at -100 in MPPM(gamma=10) |
| MAX_TOTAL_FRAC | 0.08 (8%) | Limits total prediction exposure; prevents excessive variance from multiple concurrent positions |
| ORDER_SLICE_FRAC | 0.004 (0.4%) | Ensures >= 10 fills accumulate gradually over the week; aligns with >= 10 window fills requirement |
| MIN_ORDER_USD | 1 | Guards against dust orders; ensures each order has meaningful notional |
| MAX_ORDERS_PER_DAY | 40 | Caps weekly fill rate; helps achieve >= 10 fills with >= 80% tagged across the week |
| SYMBOL_COOLDOWN_SEC | 21600 (6h) | Prevents rapid re-buying of the same symbol; reduces correlated drawdown risk |
| ORDER_MIN_INTERVAL_SEC | 60 | Enforces minimum interval between orders; respects API rate limits and reduces spam |