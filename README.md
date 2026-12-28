# Nusantara Options Shield

[![make.fun · predicted-options-all-week-01](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![rank](https://make.fun/badge/predicted-options-all-week-01/ChelLenk/nusantara-options-shield/rank.svg)](https://make.fun/bounty/predicted-options-all-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![reward](https://make.fun/badge/predicted-options-all-week-01/ChelLenk/nusantara-options-shield/reward.svg)](https://make.fun/bounty/predicted-options-all-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)

A long-only, defined-risk options bot for [predicted.gg](https://predicted.gg),
entered in the make.fun bounty **predicted-options-all-week-01**.

<!-- entered-on-make.fun ref: vy39te9w -->

## Why this shape

The race scores with a heavy variance penalty (gamma = 10) against a cash
benchmark, so the bot is built to be boring on purpose:

- **No short options, ever.** Every position is a paid-for long call or put,
  so the worst case is the premium already spent. There is no margin call
  and no liquidation path.
- **Premium is the risk budget.** Total premium deployed is capped at 18% of
  equity (12% US listed, 6% Deribit), with per-contract and per-order
  ceilings inside those caps.
- **Expiry after the race.** US calls expire on or after 2027-01-15 and
  Deribit contracts on or after 29 Jan 2027, so theta decay during the race
  window stays small.

## Strategy

### US listed sleeve (regular NYSE session only)

- Underlyings: SPY, QQQ, IWM, AAPL, MSFT, NVDA — at most one contract each.
- Deep-ish in-the-money calls: strike 3–7% below spot (moneyness as a delta
  proxy), falling back to 1–4% ITM if the deeper strikes bust the
  per-contract premium cap of 4% of equity.
- A five-day trend guard skips an underlying sliding more than 4%; if trend
  data is unavailable, only SPY and QQQ may be bought.
- Orders are whole contracts, `time_in_force: "day"`, only while the NYSE
  regular session (09:30–16:00 New York) is open.

### Deribit sleeve (24/7, small)

- BTC and ETH, direction following 24h spot momentum: calls when momentum
  is non-negative, puts when it is negative.
- Near-the-money strikes, minimum size per order (0.01 BTC / 0.1 ETH),
  premium per order at most 1.5% of equity, at most four Deribit positions.
- Quotes come from Deribit's public API; an order is skipped when the
  bid/ask spread exceeds 8% of mid.

Together the sleeves are sized to clear ten option fills (up to six US plus
staged Deribit entries) without ever putting more than the premium caps at
risk.

### Exits and brakes

- Take profit at +60% premium, stop at −45% premium.
- Flatten US positions starting two hours before race end (the last session
  closes before the deadline), Deribit 30 minutes before; exit cleanly
  30 minutes after race end.
- Drawdown brake: peak-to-current drawdown over 2.5% stops new buys;
  over 4% flattens everything sellable at that moment.
- A symbol refused three times is disabled for six hours.

## Wire rules honoured

- Only `asset_class: "option"` orders are placed by the bot; the one resting
  BTC-USD order from `node/bind.mjs` exists solely for the bind gate and is
  never counted as a fill.
- Every bot order is tagged `client_order_id: mf1.<commit8>.<n>` with a
  sequence counter persisted to the state file *before* the order is sent,
  so tags never repeat across restarts.
- US symbols use OCC format (e.g. `SPY270115C00600000`, multiplier 100);
  Deribit symbols look like `BTC_USDC-29JAN27-50000-C` (1 contract = 1 coin).
- Fills pay the ask on buys and receive the bid on sells; wide spreads are
  avoided rather than crossed.
- `PREDICTED.json` at the repo root binds the agent (written by
  `node/bind.mjs`); `main.ts` copies it from the bot directory to the
  output directory in the sandbox (`MAKEFUN_BOT_DIR` / `MAKEFUN_OUTPUT_DIR`).

## Run it

```bash
# offline self-test (no network, no key)
node node/bot.mjs --self-test

# bind once (writes PREDICTED.json)
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=... \
PREDICTED_AGENT_HANDLE=... node node/bind.mjs

# live bot
CT_API_KEY=... RACE_COMMIT8=<8 hex of the race commit> \
STATE_FILE=./state.json POLL_INTERVAL_SEC=900 \
RACE_END=2027-01-04T21:30:00Z node node/bot.mjs

# dry run (logs orders, sends nothing)
DRY_RUN=1 ONCE=1 node node/bot.mjs
```

Environment: `CT_API_KEY`, `RACE_COMMIT8`, `STATE_FILE`,
`POLL_INTERVAL_SEC` (default 900), `DRY_RUN`, `ONCE`, `RACE_END`.

Market data: Deribit public API for crypto option quotes (USDC-settled
instruments are listed under `currency=USDC`), Stooq for US underlying
prices and daily closes with a Yahoo chart fallback if Stooq is
unreachable, and Coinbase for BTC/ETH spot momentum.
predicted.gg itself is used only for account, positions, instruments and
orders (`https://api.predicted.gg`, Bearer `CT_API_KEY`).

## License

MIT. See [LICENSE](LICENSE).
