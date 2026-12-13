# Pump.fun 6h Free Paper Replay bot

![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/dagedao/pump-6h-free-replay-dec13/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/dagedao/pump-6h-free-replay-dec13/reward.svg)

Entry for the make.fun competition
[Pump.fun 6h Free Paper Replay: Top 10 Bots Share $2 (Dec 13)](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750):
a deterministic paper-trading bot on the `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by net PnL). Paper money only; no real funds
are traded.

## Strategy

Most launches that spike to a large real SOL reserve in a handful of slots
(one whale, a bundle) dump immediately, and the harness's 2-slot execution
latency means chasing that spike buys the top. The coins that kept running
in the kit's dev window were the ones that crossed a large reserve
threshold organically. So the bot buys exactly that crossing, once per coin:

- **Entry:** the first trade that takes a coin's real quote reserves to
  30 SOL, provided the coin is 25–700 slots old, no single buy exceeded
  10 SOL, and the largest buyer accounts for at most 30% of buy volume.
  Sized at the per-reply cap (1% of real reserves), at most 0.6 SOL.
- **Exits:** cut at −11% of the entry price; let winners run under a wide
  trailing stop (armed at +90%, exit on a 38% pullback from the peak);
  exit on time after 600 slots regardless, since the momentum burst that
  justified the entry is over by then.
- **Guardrail sleeve:** tiny 0.015 SOL trades on liquid coins, paced to
  complete about 23 round trips over the window (the guardrail asks for a
  ≥0.01 SOL round trip on at least 20 coins), exited at +8% / −8% /
  150 slots, never taking the last position slot.

Deterministic: no clock, no randomness, iteration only over batch events
and insertion-ordered maps, so both graded executions agree byte for byte.

## Layout

- `main.ts` — the strategy (entrypoint; the grader runs `node /bot/main.ts`).
- `vendor/makefun-bot.ts` — the kit's TypeScript bot shim, vendored
  byte-for-byte from the competition kit's `sdk/ts/makefun-bot.ts`.

## License

MIT — see [LICENSE](LICENSE).
