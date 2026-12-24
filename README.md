# Clean Pump.fun 6H Paper Trading bot

[![make.fun](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280.svg)](https://make.fun/c/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![rank](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/MiftzAphonk/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/rank.svg)](https://make.fun/c/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![reward](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/MiftzAphonk/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/reward.svg)](https://make.fun/c/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)

A deterministic paper-trading bot for the make.fun `pumpfun-replay/v2` harness
(competition page: https://make.fun/c/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280).
Paper money only; no real funds are traded.

Strategy: two long-only sleeves. A graduation sleeve buys coins whose real
SOL reserves are in the 52–84 SOL zone, taking profit at +35% and cutting at
−15%. A small guardrail churn sleeve adds the distinct-coin round trips the
guardrails require. Each mint is traded at most once.

Run by the grader as `node main.ts`; the protocol shim is vendored at
`vendor/makefun-bot.ts`.

## License

MIT — see [LICENSE](LICENSE).
