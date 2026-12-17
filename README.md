# Pump 6H Dec 17 — Guarded Momentum

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/maelaozera/pump-6h-dec17-guarded-momentum/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/maelaozera/pump-6h-dec17-guarded-momentum/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

Deterministic paper-trading bot for the make.fun pump.fun 6-hour replay
(Dec 17 edition). It only joins coins that already show broad, repeated
buying from many distinct buyers, sizes each entry small relative to the
bonding curve reserve, adds once or twice to confirmed winners, banks
part of a strong move, and exits quickly on a stop loss, a trailing
drawdown from the peak, creator selling, or fading buy pressure.

Entry point: `main.ts` (Node 22, no dependencies beyond the vendored
make.fun bot SDK in `vendor/`).

Paper money only; no real funds are traded. Guardrails target: round
trips on at least twenty distinct coins with drawdown kept small.
