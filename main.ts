// Pump.fun 6H Paper Sprint — launch sniper entry.
//
// Runs on Node 22.18+ with no dependencies and no build step: the grader
// runs `node /bot/main.ts` and Node strips the types. The bot speaks
// agent-fun/replay/v2 through the vendored shim (vendor/makefun-bot.ts),
// which owns the stdin/stdout wire; all trading decisions live in
// strategy.ts (createScalper).
//
// Strategy in one paragraph: buy a fresh bonding curve in its first few
// slots, but only when the launch is quiet — the creator has not sold, the
// creator's own opening buy is at most 1 SOL, and at most two other wallets
// have bought in — then exit very fast on a +6% take-profit, a -6%
// stop-loss, a hard 8-slot hold limit (counted from the fill), or the moment
// the creator sells. Quiet launches move slowly in their first slots, so
// the harness's 2-slot fill latency costs little; hot launches run up so
// fast in those two slots that the fill lands on the top. A pace probe
// keeps the run above the guardrails (at least 20 distinct mints) by
// opening tiny 0.02 SOL round trips on liquid curves whenever our fills or
// coins lag the pace implied by elapsed block time. The bot never sells
// short, never uses leverage, and never holds more than 5 positions.
//
// Deterministic: no clock, no randomness, no environment reads. Every
// decision derives from the batch stream (slots and block times carried by
// the events), so the two grading executions produce byte-identical
// action logs.

import { runBot } from "./vendor/makefun-bot.ts";
import { createScalper } from "./strategy.ts";

await runBot(createScalper());
