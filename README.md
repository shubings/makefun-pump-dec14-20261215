# Pump.fun 6H Paper Sprint (Dec 14): Free Entry, Top 10 Paid

![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/shubings/makefun-pump-dec14-20261215/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/shubings/makefun-pump-dec14-20261215/reward.svg)

Competition: [Pump.fun 6H Paper Sprint Dec 14 on make.fun](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic pump.fun paper-trading bot. Paper money only — no
real funds move and no wallet signs anything.

Entries combine accumulation and momentum signals with flow and
buyer-breadth filters, so a single loud wallet cannot bait the bot
in. Positions pyramid only into strength. Exits layer a hard stop,
take-profit, trailing stop, and flow-reversal exit. Paced 0.012 SOL
probes satisfy the 20-mint round-trip guardrail at minimum cost.

## Run

```bash
node main.ts
```

The grader drives `main.ts` over stdin/stdout with the replay
protocol; identical tapes produce identical trades.

## Files

- `main.ts` — protocol entry point.
- `strategy.ts` — signals, sizing, and exits.
- `vendor/` — harness types.
- `LICENSE` — MIT.
- `.makefun/owner.json` — entry wallet claim file.

Revised after a local replay: guardrail pacing re-checked.
