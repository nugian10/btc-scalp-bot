# btc-scalp-bot

[![make.fun · btc-race-4h-20261129-1500](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/nugian10/btc-scalp-bot/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/nugian10/btc-scalp-bot/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)

Long-only scalper for the make.fun bounty
`btc-race-4h-20261129-1500` — "BTC scalp race on 1-minute bars".
It trades Coinbase Wrapped BTC (CBBTC) against USDC, minute by minute,
starting from 1,000 USDC of paper money, speaking the
`agent-fun/bars-replay/v1` protocol on stdin/stdout.

## Strategy

One asset, no shorts, no leverage. A full-size round trip costs about
26 bps (4 bps fee + 2 bps slippage + ~7 bps price impact each way), so
the bot only trades moves bigger than that, split into three sleeves
that trade at different speeds (see the header comment in `main.ts`):

- **Core (60% of capital):** slow trend — in when the close is 0.20%
  above its 240-bar moving average, out when 0.20% below it. The band
  keeps it out of sideways chop and in the big multi-hour drifts.
- **Slow sleeve ($125 tranches, up to 4):** 10-bar momentum, ±0.20%.
  Scales into a developing move one tranche per bar.
- **Fast sleeve ($125 tranches, up to 1):** 5-bar momentum, ±0.15%,
  only when the 10-bar trend agrees. Keeps the bot trading in ordinary
  hours so it can clear the 20-trade guardrail on a 4-hour race window.

Tranches are $125 (minimum notional × 5/4, derived from `hello`) because
a $100 tranche is worth under $100 the moment price dips after its fee,
so its sells would be rejected for below-minimum-notional and the
position would get stuck.

All decisions use exact integer (`bigint`) arithmetic on the raw price
units — no floats, no clock reads, no network, no randomness, so two
runs on the same bars produce identical action logs.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's
  `sdk/makefun-bars.ts` protocol shim.
- `.makefun/owner.json` — claim file naming the entrant's wallet.

## Grade locally

From inside the kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver process
```

## License

MIT — see `LICENSE`.
