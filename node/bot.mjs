// SPDX-License-Identifier: MIT
// Nusantara Options Shield
// Long-only, defined-risk options bot for predicted.gg.
// Gamma = 10 punishes variance, so the design is deliberately boring:
// deep-ish in-the-money US calls with expiry after the race, plus a
// small 24/7 Deribit sleeve that follows spot momentum. No short
// options ever, so there is no liquidation path; worst case per
// position is the premium already paid, capped as a share of equity.

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

// ---------------------------------------------------------------- config
const API_BASE = process.env.PREDICTED_API_BASE ?? "https://api.predicted.gg";
const DERIBIT_BASE = "https://www.deribit.com/api/v2/public";
const API_KEY = process.env.CT_API_KEY ?? "";
const COMMIT8 = (process.env.RACE_COMMIT8 ?? "00000000").slice(0, 8);
const STATE_FILE = process.env.STATE_FILE ?? "./state.json";
const POLL_SEC = Number(process.env.POLL_INTERVAL_SEC ?? 900);
const DRY_RUN = process.env.DRY_RUN === "1" || process.env.DRY_RUN === "true";
const ONCE = process.env.ONCE === "1" || process.env.ONCE === "true";
const RACE_END_MS = Date.parse(process.env.RACE_END ?? "2027-01-04T21:30:00Z");

// Premium budgets, as fractions of account equity.
const CAP_TOTAL_PREMIUM = 0.18;
const CAP_US_PREMIUM = 0.12;
const CAP_US_PER_CONTRACT = 0.04;
const CAP_DERIBIT_PREMIUM = 0.06;
const CAP_DERIBIT_PER_ORDER = 0.015;
const MAX_DERIBIT_POSITIONS = 4;
const TAKE_PROFIT = 0.60;   // +60% premium
const STOP_LOSS = -0.45;    // -45% premium
const BRAKE_SOFT = 0.025;   // peak drawdown: stop buying
const BRAKE_HARD = 0.04;    // peak drawdown: flatten what we can
const US_UNDERLYINGS = ["SPY", "QQQ", "IWM", "AAPL", "MSFT", "NVDA"];
const MIN_US_EXPIRY = "2027-01-15";
const MIN_DERIBIT_EXPIRY_MS = Date.parse("2027-01-29T00:00:00Z");

const log = (...a) => console.log(new Date().toISOString(), "[shield]", ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- state
function loadState() {
  try {
    const s = JSON.parse(readFileSync(STATE_FILE, "utf8"));
    return { seq: 0, peakEquity: 0, refusals: {}, disabledUntil: {}, entries: {}, ...s };
  } catch {
    return { seq: 0, peakEquity: 0, refusals: {}, disabledUntil: {}, entries: {} };
  }
}
function saveState(state) {
  try { mkdirSync(dirname(STATE_FILE) || ".", { recursive: true }); } catch {}
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

// ------------------------------------------------------- OCC symbol utils
// OCC format: ROOT + YYMMDD + C/P + strike*1000 padded to 8 digits.
// Example: SPY270115C00600000 -> SPY, 2027-01-15, call, strike 600.
export function parseOcc(symbol) {
  const m = /^([A-Z]{1,6})(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/.exec(symbol ?? "");
  if (!m) return null;
  const [, root, yy, mm, dd, kind, strikeRaw] = m;
  return {
    root,
    expiry: `20${yy}-${mm}-${dd}`,
    kind: kind === "C" ? "call" : "put",
    strike: Number(strikeRaw) / 1000,
  };
}
export function buildOcc(root, expiry, kind, strike) {
  const [y, mo, d] = expiry.split("-");
  const yy = y.slice(2);
  const k = kind === "call" ? "C" : "P";
  const s = String(Math.round(strike * 1000)).padStart(8, "0");
  return `${root}${yy}${mo}${d}${k}${s}`;
}
export function isDeribitSymbol(symbol) {
  return /^(BTC|ETH)_USDC-\d{1,2}[A-Z]{3}\d{2}-\d+-[CP]$/.test(symbol ?? "");
}
export function parseDeribit(symbol) {
  const m = /^(BTC|ETH)_USDC-(\d{1,2})([A-Z]{3})(\d{2})-(\d+)-([CP])$/.exec(symbol ?? "");
  if (!m) return null;
  const months = { JAN:0,FEB:1,MAR:2,APR:3,MAY:4,JUN:5,JUL:6,AUG:7,SEP:8,OCT:9,NOV:10,DEC:11 };
  const expiryMs = Date.UTC(2000 + Number(m[4]), months[m[3]], Number(m[2]), 8, 0, 0);
  return { coin: m[1], expiryMs, strike: Number(m[5]), kind: m[6] === "C" ? "call" : "put" };
}

// ------------------------------------------------------------ pure rules
// Moneyness pick: prefer strikes 3-7% below spot (deep-ish ITM call).
// If the cheapest such contract still busts the per-contract premium
// cap, fall back to 1-4% ITM. Returns null when nothing fits.
export function pickUsCall(candidates, spot, equity) {
  const usable = candidates
    .filter((c) => c.kind === "call" && c.expiry >= MIN_US_EXPIRY && c.ask > 0)
    .map((c) => ({ ...c, moneyness: (spot - c.strike) / spot, premium: c.ask * 100 }));
  const tiers = [
    usable.filter((c) => c.moneyness >= 0.03 && c.moneyness <= 0.07),
    usable.filter((c) => c.moneyness >= 0.01 && c.moneyness < 0.03),
    usable.filter((c) => c.moneyness > 0.07 && c.moneyness <= 0.10),
  ];
  for (const tier of tiers) {
    const affordable = tier
      .filter((c) => c.premium <= CAP_US_PER_CONTRACT * equity)
      .sort((a, b) => Math.abs(a.moneyness - 0.05) - Math.abs(b.moneyness - 0.05));
    if (affordable.length) return affordable[0];
  }
  return null;
}

export function spreadOk(bid, ask, maxSpreadFrac = 0.08) {
  if (!(bid > 0) || !(ask > 0) || ask < bid) return false;
  const mid = (bid + ask) / 2;
  return (ask - bid) / mid <= maxSpreadFrac;
}

export function tagFor(commit8, n) {
  return `mf1.${String(commit8).slice(0, 8)}.${n}`;
}
export function tagValid(tag) {
  return /^mf1\.[0-9a-fA-F]{8}\.\d+$/.test(tag ?? "");
}

// Premium-cap check shared by both venues.
export function premiumWithinCaps({ venuePremium, venueCap, totalPremium, orderPremium, equity }) {
  if (orderPremium > 0.25 * equity) return false; // venue order ceiling
  if (venuePremium + orderPremium > venueCap * equity) return false;
  if (totalPremium + orderPremium > CAP_TOTAL_PREMIUM * equity) return false;
  return true;
}

// Exit decision for one long position given current premium vs entry.
export function exitDecision(entryPremium, currentPremium, nowMs, raceEndMs, isUs) {
  if (entryPremium > 0 && currentPremium > 0) {
    const ret = currentPremium / entryPremium - 1;
    if (ret >= TAKE_PROFIT) return "take-profit";
    if (ret <= STOP_LOSS) return "stop-loss";
  }
  const flattenLead = isUs ? 2 * 3600e3 : 30 * 60e3;
  if (nowMs >= raceEndMs - flattenLead) return "flatten";
  if (nowMs >= raceEndMs + 30 * 60e3) return "race-over";
  return null;
}

export function drawdownBrake(peakEquity, equity) {
  if (!(peakEquity > 0)) return "none";
  const dd = (peakEquity - equity) / peakEquity;
  if (dd > BRAKE_HARD) return "flatten";
  if (dd > BRAKE_SOFT) return "no-buy";
  return "none";
}

// ------------------------------------------------------------- NY session
export function nyParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", weekday: "short",
    hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  return { weekday: get("weekday"), hour: Number(get("hour")) % 24, minute: Number(get("minute")) };
}
export function usSessionOpen(date = new Date()) {
  const { weekday, hour, minute } = nyParts(date);
  if (weekday === "Sat" || weekday === "Sun") return false;
  const mins = hour * 60 + minute;
  return mins >= 9 * 60 + 30 && mins < 16 * 60;
}

// --------------------------------------------------------------- http io
// Every fetch carries a hard 20s abort deadline. Without it a single
// stalled upstream (predicted.gg / Deribit / Stooq / Yahoo / Coinbase)
// hangs the whole tick forever: no exception, no log, no next poll.
// A timeout now throws like any other fetch failure, so the per-sleeve
// try/catch in tick() can log it and skip just that sleeve.
async function getJson(url, headers = {}) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`);
  return res.json();
}
async function predicted(path, opts = {}) {
  const res = await fetch(`${API_BASE}${path}`, {
    ...opts,
    signal: AbortSignal.timeout(20000),
    headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json", ...(opts.headers ?? {}) },
  });
  const text = await res.text();
  let body; try { body = JSON.parse(text); } catch { body = { raw: text }; }
  if (!res.ok) throw new Error(`predicted ${path} -> ${res.status} ${text.slice(0, 200)}`);
  return body;
}

const UA_HEADERS = { "User-Agent": "Mozilla/5.0 (compatible; nusantara-options-shield/1.0)" };

// Stooq daily closes for an underlying, oldest first.
export async function stooqCloses(symbol) {
  const url = `https://stooq.com/q/d/l/?s=${symbol.toLowerCase()}.us&i=d`;
  const res = await fetch(url, { headers: UA_HEADERS, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`stooq ${symbol} -> ${res.status}`);
  const rows = (await res.text()).trim().split("\n").slice(1);
  return rows.map((r) => Number(r.split(",")[4])).filter((v) => v > 0);
}
export async function stooqSpot(symbol) {
  const url = `https://stooq.com/q/l/?s=${symbol.toLowerCase()}.us&f=sd2t2ohlcv&h&e=csv`;
  const res = await fetch(url, { headers: UA_HEADERS, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`stooq spot ${symbol} -> ${res.status}`);
  const lines = (await res.text()).trim().split("\n");
  const close = Number(lines[1]?.split(",")[6]);
  if (!(close > 0)) throw new Error(`stooq spot ${symbol}: no close`);
  return close;
}
// Yahoo chart fallback: Stooq is primary, but if it is unreachable
// the US sleeve must not starve (the gate needs a US listed fill).
export async function yahooSpotAndCloses(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?range=1mo&interval=1d`;
  const body = await getJson(url, UA_HEADERS);
  const result = body?.chart?.result?.[0];
  const spot = Number(result?.meta?.regularMarketPrice ?? 0);
  const closes = (result?.indicators?.quote?.[0]?.close ?? []).filter((v) => v > 0);
  if (!(spot > 0)) throw new Error(`yahoo ${symbol}: no price`);
  return { spot, closes };
}
export async function usSpot(symbol) {
  try { return await stooqSpot(symbol); }
  catch { return (await yahooSpotAndCloses(symbol)).spot; }
}
export async function usSpotAndCloses(symbol) {
  try {
    const spot = await stooqSpot(symbol);
    let closes = null;
    try { closes = await stooqCloses(symbol); } catch { closes = null; }
    return { spot, closes };
  } catch {
    return yahooSpotAndCloses(symbol);
  }
}

// Five-day trend guard: block buying into a sharp slide (>4% in 5 closes).
export function trendOk(closes) {
  if (!closes || closes.length < 6) return true;
  const recent = closes.slice(-6);
  return recent[recent.length - 1] / recent[0] - 1 > -0.04;
}

export async function coinbaseSpotAndMomentum(coin) {
  const ticker = await getJson(`https://api.exchange.coinbase.com/products/${coin}-USD/ticker`);
  const spot = Number(ticker.price);
  // Hourly candles, newest first: [time, low, high, open, close, volume]
  const candles = await getJson(`https://api.exchange.coinbase.com/products/${coin}-USD/candles?granularity=3600`);
  const dayAgoClose = Number(candles?.[24]?.[4] ?? candles?.at(-1)?.[4]);
  const momentum24h = dayAgoClose > 0 ? spot / dayAgoClose - 1 : 0;
  return { spot, momentum24h };
}

export async function deribitInstruments(coin) {
  // USDC-settled options live under currency=USDC on Deribit, not
  // under currency=BTC/ETH (those return the coin-margined book).
  const body = await getJson(`${DERIBIT_BASE}/get_instruments?currency=USDC&kind=option&expired=false`);
  return (body.result ?? []).filter((i) => i.instrument_name?.startsWith(`${coin}_USDC-`));
}
export async function deribitTicker(name) {
  const body = await getJson(`${DERIBIT_BASE}/ticker?instrument_name=${encodeURIComponent(name)}`);
  return body.result ?? {};
}

// Pick a near-ATM Deribit contract in the momentum direction.
// Earliest expiry at/after the floor wins first (cheapest theta that
// still outlives the race), then the strike closest to spot. Sorting
// by strike alone would drift into far-dated, premium-heavy expiries.
export function pickDeribit(instruments, spot, kind) {
  const parsed = instruments
    .map((i) => ({ name: i.instrument_name, ...parseDeribit(i.instrument_name) }))
    .filter((i) => i.kind === kind && i.expiryMs >= MIN_DERIBIT_EXPIRY_MS && i.strike > 0);
  if (!parsed.length) return null;
  const earliest = Math.min(...parsed.map((i) => i.expiryMs));
  return parsed
    .filter((i) => i.expiryMs === earliest)
    .sort((a, b) => Math.abs(a.strike - spot) - Math.abs(b.strike - spot))[0] ?? null;
}

// Staging rule for the Deribit sleeve: first entry per coin is
// immediate, later entries for the same coin wait at least eight
// hours, so fills accumulate over the week instead of in one tick.
export function deribitStagingOk(lastBuyMs, nowMs, heldForCoin) {
  if (heldForCoin >= 2) return false;
  if (lastBuyMs == null) return true;
  return nowMs - lastBuyMs >= 8 * 3600e3;
}

// ------------------------------------------------------------ order flow
async function placeOrder(state, { symbol, side, qty, tif }) {
  state.seq += 1;
  const clientOrderId = tagFor(COMMIT8, state.seq);
  saveState(state); // persist counter BEFORE sending, so tags never repeat
  const payload = {
    client_order_id: clientOrderId, symbol, asset_class: "option",
    side, type: "market", qty: String(qty), time_in_force: tif,
  };
  if (DRY_RUN) { log("DRY_RUN order", JSON.stringify(payload)); return { dryRun: true }; }
  try {
    const out = await predicted("/v1/orders", { method: "POST", body: JSON.stringify(payload) });
    log("order ok", clientOrderId, symbol, side, qty);
    delete state.refusals[symbol];
    return out;
  } catch (err) {
    const n = (state.refusals[symbol] ?? 0) + 1;
    state.refusals[symbol] = n;
    if (n >= 3) {
      state.disabledUntil[symbol] = Date.now() + 6 * 3600e3;
      log("symbol disabled 6h after 3 refusals:", symbol);
    }
    saveState(state);
    log("order refused", symbol, String(err).slice(0, 200));
    return null;
  }
}
const symbolDisabled = (state, symbol) => (state.disabledUntil[symbol] ?? 0) > Date.now();

// --------------------------------------------------------------- one tick
async function tick(state) {
  const now = Date.now();
  if (now > RACE_END_MS + 30 * 60e3) { log("race over +30m; exiting clean"); return false; }

  log("tick stage=account");
  let account;
  try {
    account = DRY_RUN && !API_KEY ? { equity: 10000 } : await predicted("/v1/account");
  } catch (e) { log("tick stage=account fail; skip tick", String(e).slice(0, 200)); return true; }
  const equity = Number(account.equity ?? account.cash ?? 0);
  if (!(equity > 0)) { log("no equity read; skipping tick"); return true; }
  state.peakEquity = Math.max(state.peakEquity, equity);
  const brake = drawdownBrake(state.peakEquity, equity);
  log(`equity=${equity.toFixed(2)} peak=${state.peakEquity.toFixed(2)} brake=${brake} usOpen=${usSessionOpen()}`);

  // First fetch after the equity log: previously unbounded, so a stall
  // here looked exactly like "hangs right after equity". Now it times
  // out in 20s, logs, and skips this tick instead of trading blind.
  log("tick stage=positions");
  let positionsBody;
  try {
    positionsBody = DRY_RUN && !API_KEY ? { items: [] } : await predicted("/v1/positions");
  } catch (e) { log("tick stage=positions fail; skip tick", String(e).slice(0, 200)); return true; }
  const positions = (positionsBody.items ?? []).filter((p) => Number(p.qty) !== 0);
  const held = new Map(positions.map((p) => [p.symbol, p]));

  // Premium already deployed, estimated from entry records / avg entry.
  let usPremium = 0, deribitPremium = 0, deribitCount = 0;
  for (const p of positions) {
    const entry = state.entries[p.symbol];
    const prem = entry?.premiumTotal ?? Math.abs(Number(p.qty)) * Number(p.avg_entry_price ?? 0) * (isDeribitSymbol(p.symbol) ? 1 : 100);
    if (isDeribitSymbol(p.symbol)) { deribitPremium += prem; deribitCount += 1; }
    else usPremium += prem;
  }
  const totalPremium = usPremium + deribitPremium;

  // ---- exits first: TP / SL / flatten / hard brake
  log(`tick stage=exits positions=${positions.length}`);
  for (const p of positions) {
   try {
    const isUs = !isDeribitSymbol(p.symbol);
    if (isUs && !usSessionOpen()) continue; // cannot sell US outside session
    let currentPremium = null;
    try {
      if (!isUs) {
        const t = await deribitTicker(p.symbol);
        currentPremium = Number(t.best_bid_price ?? 0) * Math.abs(Number(p.qty));
      } else {
        const parsed = parseOcc(p.symbol);
        if (parsed) currentPremium = estimateBidPremium(parsed, await usSpot(parsed.root), Number(p.qty));
      }
    } catch (e) { log("exit premium fail; time-based exits still apply", p.symbol, String(e).slice(0, 200)); }
    const entryPremium = state.entries[p.symbol]?.premiumTotal ?? null;
    const decision = brake === "flatten" ? "flatten"
      : exitDecision(entryPremium ?? 0, currentPremium ?? 0, now, RACE_END_MS, isUs);
    if (decision && Number(p.qty) > 0) {
      log(`exit ${p.symbol} (${decision}) qty=${p.qty}`);
      const out = await placeOrder(state, {
        symbol: p.symbol, side: "sell", qty: Math.abs(Number(p.qty)),
        tif: isUs ? "day" : "gtc",
      });
      if (out) delete state.entries[p.symbol];
    }
   } catch (e) { log("tick stage=exits fail; skip position", p.symbol, String(e).slice(0, 200)); }
  }
  if (brake !== "none") { saveState(state); return true; }
  if (now >= RACE_END_MS - 2 * 3600e3) { saveState(state); return true; } // flatten window: no new buys

  // ---- US sleeve: one deep-ish ITM call per underlying
  log(`tick stage=us usOpen=${usSessionOpen()}`);
  if (usSessionOpen()) {
    for (const underlying of US_UNDERLYINGS) {
     try {
      if ([...held.keys()].some((s) => parseOcc(s)?.root === underlying)) continue;
      let spot, closes = null;
      try { ({ spot, closes } = await usSpotAndCloses(underlying)); }
      catch (e) { log("spot fail", underlying, String(e)); continue; }
      if (closes === null && underlying !== "SPY" && underlying !== "QQQ") {
        log("no trend data; only SPY/QQQ allowed, skip", underlying); continue;
      }
      if (closes && !trendOk(closes)) { log("5d trend down sharply, skip", underlying); continue; }

      log(`tick stage=instruments underlying=${underlying}`);
      let candidates;
      try { candidates = await fetchUsCandidates(underlying, spot); }
      catch (e) { log("tick stage=instruments fail; skip underlying", underlying, String(e).slice(0, 200)); continue; }
      const pick = pickUsCall(candidates, spot, equity);
      if (!pick) { log("no affordable ITM call", underlying, "spot", spot); continue; }
      if (symbolDisabled(state, pick.symbol)) continue;
      if (!premiumWithinCaps({ venuePremium: usPremium, venueCap: CAP_US_PREMIUM, totalPremium, orderPremium: pick.premium, equity })) {
        log("US premium cap reached; skip", underlying); continue;
      }
      log(`buy US ${pick.symbol} strike=${pick.strike} spot=${spot} premium~${pick.premium.toFixed(2)}`);
      const out = await placeOrder(state, { symbol: pick.symbol, side: "buy", qty: 1, tif: "day" });
      if (out) {
        state.entries[pick.symbol] = { premiumTotal: pick.premium, qty: 1, at: now };
        usPremium += pick.premium;
      }
     } catch (e) { log("tick stage=us fail; skip underlying", underlying, String(e).slice(0, 200)); }
    }
  }
  log("tick stage=us done");

  // ---- Deribit sleeve: small, momentum-aligned, 24/7
  log(`tick stage=deribit deribitCount=${deribitCount}`);
  if (deribitCount < MAX_DERIBIT_POSITIONS) {
    for (const coin of ["BTC", "ETH"]) {
     try {
      if (deribitCount >= MAX_DERIBIT_POSITIONS) break;
      const minQty = coin === "BTC" ? 0.01 : 0.1;
      const heldForCoin = positions
        .filter((p) => parseDeribit(p.symbol)?.coin === coin)
        .reduce((sum, p) => sum + Math.abs(Number(p.qty)) / minQty, 0);
      if (!deribitStagingOk(state.lastDeribitBuy?.[coin], now, heldForCoin)) continue;
      let spot, momentum24h;
      try { ({ spot, momentum24h } = await coinbaseSpotAndMomentum(coin)); }
      catch (e) { log("coinbase fail", coin, String(e)); continue; }
      const kind = momentum24h >= 0 ? "call" : "put";
      let instruments;
      try { instruments = await deribitInstruments(coin); }
      catch (e) { log("deribit instruments fail", coin, String(e)); continue; }
      const pick = pickDeribit(instruments, spot, kind);
      if (!pick || symbolDisabled(state, pick.name)) { log("no deribit pick", coin, kind); continue; }
      const ticker = await deribitTicker(pick.name)
        .catch((e) => { log("deribit ticker fail; skip coin", pick.name, String(e).slice(0, 200)); return null; });
      const bid = Number(ticker?.best_bid_price ?? 0);
      const ask = Number(ticker?.best_ask_price ?? 0);
      if (!spreadOk(bid, ask, 0.08)) { log("deribit spread too wide", pick.name, bid, ask); continue; }
      const qty = coin === "BTC" ? 0.01 : 0.1;
      const premium = ask * qty; // USDC-settled: ask quoted in USDC per coin
      if (premium > CAP_DERIBIT_PER_ORDER * equity) { log("deribit premium over per-order cap", pick.name, premium); continue; }
      if (!premiumWithinCaps({ venuePremium: deribitPremium, venueCap: CAP_DERIBIT_PREMIUM, totalPremium: usPremium + deribitPremium, orderPremium: premium, equity })) {
        log("deribit premium cap reached; skip", coin); continue;
      }
      log(`buy Deribit ${pick.name} qty=${qty} ask=${ask} premium~${premium.toFixed(2)} momentum24h=${(momentum24h * 100).toFixed(2)}%`);
      const out = await placeOrder(state, { symbol: pick.name, side: "buy", qty, tif: "gtc" });
      if (out) {
        const prev = state.entries[pick.name];
        state.entries[pick.name] = {
          premiumTotal: (prev?.premiumTotal ?? 0) + premium,
          qty: (prev?.qty ?? 0) + qty, at: now,
        };
        state.lastDeribitBuy = { ...(state.lastDeribitBuy ?? {}), [coin]: now };
        deribitPremium += premium; deribitCount += 1;
      }
     } catch (e) { log("tick stage=deribit fail; skip coin", coin, String(e).slice(0, 200)); }
    }
  }
  log("tick stage=deribit done");

  saveState(state);
  log("tick stage=done");
  return true;
}

// US listed candidates from predicted instruments, with ask estimated
// from intrinsic value + a small time-value allowance when the venue
// does not quote. The fill itself pays the venue ask; the estimate is
// only for premium-cap sizing, so it errs on the high side.
async function fetchUsCandidates(underlying, spot) {
  const out = [];
  let cursor = null;
  for (let page = 0; page < 20; page += 1) {
    const qs = new URLSearchParams({ asset_class: "option", underlying, limit: "200" });
    if (cursor) qs.set("cursor", cursor);
    const body = DRY_RUN && !API_KEY ? { items: [], has_more: false } : await predicted(`/v1/instruments?${qs}`);
    const items = body.items ?? body.instruments ?? body.data ?? [];
    for (const it of items) {
      const symbol = it.symbol ?? it.instrument_name ?? "";
      const parsed = parseOcc(symbol);
      if (!parsed || parsed.root !== underlying) continue;
      if (parsed.expiry < MIN_US_EXPIRY) continue;
      const status = String(it.status ?? (it.tradable === false ? "halted" : "active")).toLowerCase();
      if (it.tradable === false || ["halted", "inactive", "delisted"].includes(status)) continue;
      const ask = Number(it.ask ?? it.ask_price ?? it.best_ask ?? 0);
      out.push({ symbol, ...parsed, ask: ask > 0 ? ask : estimateAsk(parsed, spot) });
    }
    if (!body.has_more) break;
    cursor = body.next_cursor ?? body.cursor ?? items.at(-1)?.symbol ?? null;
    if (!cursor) break;
  }
  return out;
}
export function estimateAsk(parsed, spot) {
  if (!(spot > 0)) return 0;
  const intrinsic = parsed.kind === "call" ? Math.max(spot - parsed.strike, 0) : Math.max(parsed.strike - spot, 0);
  return intrinsic * 1.08 + spot * 0.004; // intrinsic + conservative time value
}
// Rough current premium for a held US contract, for TP/SL only.
// Bid-side estimate: intrinsic plus a thinner time-value allowance,
// so exits trigger on real moves, not on the entry-side markup.
export function estimateBidPremium(parsed, spot, qty) {
  if (!(spot > 0)) return null;
  const intrinsic = parsed.kind === "call" ? Math.max(spot - parsed.strike, 0) : Math.max(parsed.strike - spot, 0);
  return (intrinsic + spot * 0.002) * 100 * Math.abs(qty);
}

// ------------------------------------------------------------------ main
async function main() {
  if (process.argv.includes("--self-test")) { runSelfTest(); return; }
  if (!API_KEY && !DRY_RUN) { log("CT_API_KEY missing and DRY_RUN off; refusing to start"); process.exit(1); }
  const state = loadState();
  log(`start commit8=${COMMIT8} dryRun=${DRY_RUN} poll=${POLL_SEC}s raceEnd=${new Date(RACE_END_MS).toISOString()}`);
  for (;;) {
    let keepGoing = true;
    try { keepGoing = await tick(state); }
    catch (err) { log("tick error; poll loop continues", String(err).slice(0, 300)); }
    log(`tick stage=done keepGoing=${keepGoing} once=${ONCE}`);
    if (!keepGoing || ONCE) break;
    await sleep(POLL_SEC * 1000);
  }
  log("done");
}

// -------------------------------------------------------------- self-test
function runSelfTest() {
  let pass = 0, fail = 0;
  const check = (name, cond) => { if (cond) { pass += 1; console.log("ok -", name); } else { fail += 1; console.log("FAIL -", name); } };

  const occ = parseOcc("SPY270115C00600000");
  check("OCC parse root/expiry/kind/strike", occ.root === "SPY" && occ.expiry === "2027-01-15" && occ.kind === "call" && occ.strike === 600);
  check("OCC build round-trip", buildOcc("SPY", "2027-01-15", "call", 600) === "SPY270115C00600000");
  check("OCC put fractional strike", parseOcc(buildOcc("AAPL", "2027-02-19", "put", 237.5)).strike === 237.5);
  check("OCC rejects junk", parseOcc("BTC-USD") === null && parseOcc("") === null);
  const der = parseDeribit("BTC_USDC-29JAN27-50000-C");
  check("Deribit parse", der.coin === "BTC" && der.strike === 50000 && der.kind === "call" && der.expiryMs >= MIN_DERIBIT_EXPIRY_MS);
  check("Deribit symbol test", isDeribitSymbol("ETH_USDC-29JAN27-3000-P") && !isDeribitSymbol("SPY270115C00600000"));

  // A deep-ITM SPY contract costs ~$3,400 of premium; the 4%-per-contract
  // cap only admits it on a six-figure paper account, which is the point:
  // on a small account the bot skips rather than over-concentrating.
  const spot = 600, equity = 100000;
  const cands = [
    { symbol: "SPY270115C00600000", root: "SPY", expiry: "2027-01-15", kind: "call", strike: 600, ask: 12 },
    { symbol: "SPY270115C00570000", root: "SPY", expiry: "2027-01-15", kind: "call", strike: 570, ask: 34 },
    { symbol: "SPY270115C00540000", root: "SPY", expiry: "2027-01-15", kind: "call", strike: 540, ask: 62 },
    { symbol: "SPY261231C00570000", root: "SPY", expiry: "2026-12-31", kind: "call", strike: 570, ask: 31 },
  ];
  const pick = pickUsCall(cands, spot, equity);
  check("moneyness pick prefers 3-7% ITM within cap", pick?.strike === 570);
  check("moneyness pick respects expiry floor", pick?.expiry >= MIN_US_EXPIRY);
  check("per-contract cap blocks everything when equity tiny", pickUsCall(cands, spot, 500) === null);

  check("premium caps: inside", premiumWithinCaps({ venuePremium: 0, venueCap: 0.12, totalPremium: 0, orderPremium: 300, equity: 10000 }));
  check("premium caps: venue bust", !premiumWithinCaps({ venuePremium: 1100, venueCap: 0.12, totalPremium: 1100, orderPremium: 300, equity: 10000 }));
  check("premium caps: total bust", !premiumWithinCaps({ venuePremium: 0, venueCap: 0.12, totalPremium: 1700, orderPremium: 300, equity: 10000 }));
  check("premium caps: 25% order ceiling", !premiumWithinCaps({ venuePremium: 0, venueCap: 0.5, totalPremium: 0, orderPremium: 2600, equity: 10000 }));

  check("spread gate ok", spreadOk(9.8, 10.2, 0.08));
  check("spread gate wide", !spreadOk(9.0, 11.0, 0.08));
  check("spread gate no bid", !spreadOk(0, 10, 0.08));

  check("tag format", tagFor("abcd1234", 7) === "mf1.abcd1234.7" && tagValid("mf1.abcd1234.7") && !tagValid("mf1.xyz.7"));

  // 2026-12-28 is a Monday; 15:00Z = 10:00 NY (EST) -> open. 02:00Z -> closed.
  check("session open Mon 15:00Z", usSessionOpen(new Date("2026-12-28T15:00:00Z")) === true);
  check("session closed Mon 02:00Z", usSessionOpen(new Date("2026-12-28T02:00:00Z")) === false);
  check("session closed Sat", usSessionOpen(new Date("2027-01-02T15:00:00Z")) === false);
  check("session closed after 16:00 NY", usSessionOpen(new Date("2026-12-28T21:30:00Z")) === false);

  const end = Date.parse("2027-01-04T21:30:00Z");
  check("exit take-profit +60%", exitDecision(100, 165, end - 86400e3, end, true) === "take-profit");
  check("exit stop-loss -45%", exitDecision(100, 50, end - 86400e3, end, true) === "stop-loss");
  check("exit hold mid-range", exitDecision(100, 110, end - 86400e3, end, true) === null);
  check("exit US flatten 2h before end", exitDecision(100, 110, end - 90 * 60e3, end, true) === "flatten");
  check("exit Deribit not flattened at 90m", exitDecision(100, 110, end - 90 * 60e3, end, false) === null);
  check("exit Deribit flatten 30m before end", exitDecision(100, 110, end - 20 * 60e3, end, false) === "flatten");

  check("brake none", drawdownBrake(10000, 9900) === "none");
  check("brake no-buy >2.5%", drawdownBrake(10000, 9700) === "no-buy");
  check("brake flatten >4%", drawdownBrake(10000, 9500) === "flatten");
  check("trend guard blocks sharp slide", trendOk([100, 99, 97, 96, 95, 94]) === false);
  check("trend guard allows mild dip", trendOk([100, 100, 99, 99, 98, 98]) === true);

  const deribitList = [
    { instrument_name: "BTC_USDC-25DEC26-90000-C" },
    { instrument_name: "BTC_USDC-29JAN27-88000-C" },
    { instrument_name: "BTC_USDC-29JAN27-95000-C" },
    { instrument_name: "BTC_USDC-26MAR27-90000-C" },
    { instrument_name: "BTC_USDC-29JAN27-90000-P" },
  ];
  check("deribit pick earliest expiry, near ATM",
    pickDeribit(deribitList, 90500, "call")?.name === "BTC_USDC-29JAN27-88000-C");
  check("deribit staging first entry immediate", deribitStagingOk(null, 1000, 0) === true);
  check("deribit staging second waits 8h", deribitStagingOk(0, 3600e3, 1) === false && deribitStagingOk(0, 9 * 3600e3, 1) === true);
  check("deribit staging caps two per coin", deribitStagingOk(0, 99 * 3600e3, 2) === false);
  check("ask estimate above intrinsic", estimateAsk({ kind: "call", strike: 570 }, 600) > 30);
  check("bid premium estimate scales x100", estimateBidPremium({ kind: "call", strike: 570 }, 600, 1) > 3000);

  console.log(`self-test: ${pass} pass, ${fail} fail`);
  if (fail > 0) process.exit(1);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
