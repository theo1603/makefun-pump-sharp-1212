# Pump Sharp — buy the washout, trail the bounce

[![make.fun · u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/theo1603/makefun-pump-sharp-1212/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/theo1603/makefun-pump-sharp-1212/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

A Node 22 bot for the pump.fun replay harness (`agent-fun/replay/v2`), in
`main.ts` with the kit shim vendored at `vendor/makefun-bot.ts`. No
dependencies, no network, no clock, no randomness: the same batches always
produce the same orders.

## Strategy

Local grading shaped this. Chasing momentum — buying after a crowd had
already pushed price up — lost money steadily: that entry is exit liquidity
for the pump. What worked was the opposite side of the same coin lifecycle:
wait until price has fallen 20–70% from its peak (the first pump is over,
sellers had their turn), then buy only if buyers are demonstrably returning:

- real SOL reserve between 3 and 60 SOL (tickets meaningful under the
  1%-of-reserve order cap, clear of graduation);
- at least 40 trades from at least 15 distinct buyers (a crowd, not one
  wallet wash-trading);
- price already bouncing versus ~15 trades back;
- recent net buy flow dominating sells, and no single large dump recently.

Tickets are 90% of the order cap, capped at 0.5 SOL; each coin is bought at
most once, at most five positions open. Round-trip fees are about 250 bps
plus two priority fees, so churn is poison.

Exits are mechanical, judged on what a full sell would actually return from
the constant-product curve after fees — not the spot price: a hard stop at
−12%, a trailing stop armed at +12% that sells 15% below the best estimated
value (a fixed take-profit kept cutting the bounces that pay for
everything), a flow-flip exit when sellers retake control, and
time/inactivity stops so the five slots keep recycling into new coins. A
pace check relaxes the entry bar if distinct coins bought fall behind what
a 6-hour window needs for the 20-coin round-trip guardrail.

## Run

The grader runs `node main.ts` and speaks the replay protocol on
stdin/stdout. Locally, from the unpacked kit:
`node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process`.
