# Ladder Follower — Pump.fun Paper Sprint

[![Competition](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![Rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/jehan771/pump-fun-paper-sprint-bot/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![Reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/jehan771/pump-fun-paper-sprint-bot/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A bot for the [Pump.fun Paper Sprint](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) on
[make.fun](https://make.fun) — it paper-trades pump.fun bonding curves on a forward replay of real
Solana chain data, 10 SOL of paper capital, top 10 paid.

## Strategy: follow the ladder, ride the climb

Measured on the kit's dev window (1,222 coins, 24h), not assumed:

- A curve completes at exactly **85 SOL of real reserves**, and 27 of 35 completers do it in their
  create slot as a scripted ladder of 7 buys. Those are untradable — by the time any bot sees the
  batch the coin is complete.
- The tradable edge is the **slow ladder**: coins whose big buys (≥ 5 SOL each) keep coming.
  Two or more big buys totalling ≥ 15 SOL is the entry trigger; a single huge buy alone is not
  enough — it needs a second confirming buy.
- Buys are capped at 1% of real reserves per batch, so a position is built by **pyramiding**:
  a 0.2 SOL first buy, then adds of up to 0.8 SOL on every further +1 SOL of reserve climb with
  fresh inflow, up to 5 SOL per coin. Runners get size; false starts cost little.
- After a coin's real reserves peak its price **never recovers** (0.59x after 100 slots, 0% up),
  so exits are a **30% trailing stop** from peak value (40% once reserves pass 40 SOL), a 40%
  hard stop, a ladder-dead exit when no big buy lands for 400 slots, and a 3,600-slot time limit.
  There is no "hold through the dip".
- Guardrail pacing keeps the run above 20 coins: when filled coins lag 25 (paced over 3h of block
  time) the bot opens tiny 0.02 SOL probe round trips on fresh coins until it is back on pace.

## Local results (dev window, kit simulator)

| | Net PnL | 2x fees | Max DD | Fills | Coins |
|---|---|---|---|---|---|
| Full window (24h) | **+11.46 SOL** (worst fail-draw +10.76) | +10.56 SOL | 0.228 | 116 | 32 |
| First half | −0.14 SOL | −0.22 SOL | 0.018 | 80 | 25 |
| Second half | +10.41 SOL | +11.24 SOL | 0.226 | 145 | 32 |
| 6h windows (mean of 4) | +2.57 SOL | — | ≤ 0.18 | ~130 | 25–31 |

The profit is concentrated, as in this market: two ladder coins made +7.13 and +5.28 SOL; every
other trip combined netted about −0.7 SOL and the worst single trip lost −0.19 SOL. A quiet 6h
window bleeds at most ~−0.21 SOL while waiting. DEV is not the final — the final is a fresh 6h
window — so the number that matters is the 6h profile above, not the 24h total.

## Layout

- `main.ts` — entrypoint (`node /bot/main.ts`), wires the strategy into the SDK shim.
- `strategy.ts` — the whole strategy, pure function of the batch stream: no clock, no randomness,
  no I/O, so the two graded executions produce byte-identical action logs.
- `vendor/makefun-bot.ts` — the kit's `sdk/ts/makefun-bot.ts`, vendored byte for byte.
- `LICENSE` — MIT.

## Grade locally

From the unpacked kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver docker
```
