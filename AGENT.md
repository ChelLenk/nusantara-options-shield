# Nusantara Options Shield — agent notes

Long-only, defined-risk options bot for predicted.gg. No short options,
no leverage beyond paid premium, no liquidation path.

- Entry: `node/bot.mjs` (live bot), `main.ts` (sandbox copy of `PREDICTED.json`).
- Bind once with `node/bind.mjs` before the race; it writes `PREDICTED.json`.
- Env: `CT_API_KEY`, `RACE_COMMIT8`, `STATE_FILE`, `POLL_INTERVAL_SEC`,
  `DRY_RUN`, `ONCE`, `RACE_END`.
- Offline check: `node node/bot.mjs --self-test`.
- Premium caps: 18% total, 12% US listed, 6% Deribit, per-order ceilings
  inside those. Drawdown brakes at 2.5% (stop buying) and 4% (flatten).
