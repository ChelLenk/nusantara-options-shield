// SPDX-License-Identifier: MIT
// Nusantara Options Shield — sandbox entry point.
// The live trading bot lives in node/bot.mjs and runs on predicted.gg.
// This file only proves the sandbox copy contract: PREDICTED.json from
// the bot directory is copied verbatim into the output directory.

import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";

const botDir = process.env.MAKEFUN_BOT_DIR ?? "/bot";
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
const source = join(botDir, "PREDICTED.json");
const target = join(outputDir, "PREDICTED.json");

interface PredictedRecord {
  handle?: string;
  order?: unknown;
  receipt?: unknown;
}

function readRecord(path: string): PredictedRecord {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("PREDICTED.json is not a JSON object");
  }
  return parsed as PredictedRecord;
}

function main(): void {
  if (!existsSync(source)) {
    console.log(`[shield] no PREDICTED.json at ${source}; nothing to copy`);
    return;
  }
  const record = readRecord(source);
  mkdirSync(outputDir, { recursive: true });
  // Copy via a temp file in the same directory, then rename, so a
  // reader never sees a half-written PREDICTED.json.
  const staging = join(outputDir, ".PREDICTED.json.tmp");
  copyFileSync(source, staging);
  renameSync(staging, target);
  const bytes = statSync(target).size;
  const who = record.handle ? ` for ${record.handle}` : "";
  const parts = [
    record.order ? "order" : null,
    record.receipt ? "receipt" : null,
  ].filter(Boolean).join("+");
  console.log(
    `[shield] copied PREDICTED.json${who} (${bytes} bytes${parts ? `, ${parts}` : ""}) to ${target}`,
  );
}

try {
  main();
} catch (err) {
  console.error(`[shield] PREDICTED.json copy failed: ${String(err)}`);
  process.exitCode = 1;
}
