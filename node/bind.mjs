// SPDX-License-Identifier: MIT
// Bind this repo to a predicted.gg agent for the make.fun gate.
// Places one tiny resting BTC-USD limit order whose client_order_id
// carries a nonce derived from the competition slug, account and
// agent ids, then writes PREDICTED.json at the repo root.

import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const API_BASE = process.env.PREDICTED_API_BASE ?? "https://api.predicted.gg";
const API_KEY = process.env.CT_API_KEY ?? "";
const ACCOUNT_ID = process.env.MAKEFUN_ACCOUNT_ID ?? "";
const AGENT_ID = process.env.PREDICTED_AGENT_ID ?? "";
const HANDLE = process.env.PREDICTED_AGENT_HANDLE ?? "";
const SLUG = process.env.COMPETITION_SLUG ?? "predicted-options-all-week-01";

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
function base32(bytes, length) {
  let bits = 0, value = 0, out = "";
  for (const b of bytes) {
    value = (value << 8) | b; bits += 8;
    while (bits >= 5 && out.length < length) {
      out += BASE32[(value >>> (bits - 5)) & 31]; bits -= 5;
    }
    if (out.length >= length) break;
  }
  return out.slice(0, length);
}

export function bindNonce(slug, accountId, agentId) {
  const digest = createHash("sha256")
    .update(`makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`)
    .digest();
  return `mf1:${base32(digest, 40)}`;
}

function selfTest() {
  const nonce = bindNonce("predicted-options-all-week-01", "acct-test", "agent-test");
  const ok = /^mf1:[a-z2-7]{40}$/.test(nonce);
  console.log(ok ? "ok -" : "FAIL -", "bind nonce lowercase base32", nonce);
  // Deterministic: same inputs, same nonce; different slug, different nonce.
  const again = bindNonce("predicted-options-all-week-01", "acct-test", "agent-test");
  const other = bindNonce("other-slug", "acct-test", "agent-test");
  const det = nonce === again && nonce !== other;
  console.log(det ? "ok -" : "FAIL -", "bind nonce deterministic + slug-sensitive");
  if (!ok || !det) process.exit(1);
}

async function main() {
  if (process.argv.includes("--self-test")) { selfTest(); return; }
  const missing = [
    ["CT_API_KEY", API_KEY], ["MAKEFUN_ACCOUNT_ID", ACCOUNT_ID],
    ["PREDICTED_AGENT_ID", AGENT_ID], ["PREDICTED_AGENT_HANDLE", HANDLE],
  ].filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) {
    console.error("missing env:", missing.join(", "));
    process.exit(1);
  }
  const nonce = bindNonce(SLUG, ACCOUNT_ID, AGENT_ID);
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) {
    console.error("bind nonce malformed (must be mf1: + 40 lowercase base32 chars)");
    process.exit(1);
  }
  const payload = {
    client_order_id: nonce, symbol: "BTC-USD", asset_class: "crypto",
    side: "buy", type: "limit", qty: "0.0001", limit_price: "1",
    time_in_force: "gtc",
  };
  const res = await fetch(`${API_BASE}/v1/orders`, {
    method: "POST",
    headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  if (!res.ok) { console.error(`bind order -> ${res.status} ${text.slice(0, 300)}`); process.exit(1); }
  const body = JSON.parse(text);
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const record = { handle: HANDLE, order: body.order ?? body, receipt: body.receipt ?? null };
  writeFileSync(join(root, "PREDICTED.json"), JSON.stringify(record, null, 2) + "\n");
  console.log("wrote PREDICTED.json for", HANDLE, "slug", SLUG);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
