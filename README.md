[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/arwin0204/pumpfun-6h-paper-sprint/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/arwin0204/pumpfun-6h-paper-sprint/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

# Pump.fun 6H Paper Sprint — Launch Sniper

Deterministic paper-trading bot for make.fun's `pumpfun-replay/v2` harness
(`pumpfun-forward-6h`, ranked by `net_pnl`, 10 SOL paper capital).

## How it trades

- **Entry — quiet launches only.** A fresh bonding curve becomes a buy in
  its first 3 slots, and only when the launch is quiet: the creator has
  not sold, the creator's own opening buy is at most 1 SOL, at most 2
  other wallets have bought in, non-creator sells do not outweigh their
  buys, and real SOL reserves sit between 1 and 30. One fixed 0.03 SOL
  buy per mint (capped at 1% of real reserves, never below 0.02 SOL),
  never more than one entry per mint. Quiet launches move slowly in
  their first slots, so the harness's 2-slot fill latency costs little;
  hot launches run up so fast in those two slots that a fill lands on
  the top (verified against the dev dataset).
- **Exit — very fast, whole.** A position is sold in full on the first of:
  +6% take-profit, −6% stop-loss, a hard 8-slot hold limit (counted from
  the fill), or the moment the creator sells.
- **Guardrail probes.** Tiny 0.02 SOL round trips on liquid curves keep the
  run on pace for the ≥20 distinct mints guardrail whenever our own fills
  or coins lag the pace implied by elapsed block time. Probe cost is a few
  hundredths of a SOL over a whole run.
- **Risk limits.** At most 4 snipe positions plus 1 probe (harness cap is
  5 open positions), so worst-case exposure is well under 1 SOL of the
  10 SOL capital and max drawdown stays far below the 50% guardrail. No
  shorts, no leverage.

## Files

- `main.ts` — entrypoint (`node /bot/main.ts`), wires the shim to the strategy.
- `strategy.ts` — the scalper: tape keeping, entry signal, exits, probes.
- `vendor/makefun-bot.ts` — verbatim copy of the kit SDK shim
  (`sdk/ts/makefun-bot.ts`); it owns the replay protocol wire.

## Run

```sh
node main.ts   # speaks agent-fun/replay/v2 on stdin/stdout
```

Grade locally against the dev window from the unpacked kit directory
(Docker unavailable here, so the process driver is used):

```sh
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver process
```

## Determinism

No clock, no randomness, no environment reads. All decisions derive from
slot numbers and block times carried by the replay events, so the two
grading executions produce byte-identical action logs.

## License

MIT — see `LICENSE`.
