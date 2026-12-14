// Pump.fun 6H Paper Sprint entry: momentum-confirmed launch sniper.
// Run by the grader as `node /bot/main.ts`; the strategy lives in strategy.ts and the protocol
// (hello / batch / orders, one batch per slot) in the vendored SDK shim.

import { runBot } from './vendor/makefun-bot.ts';
import { SniperStrategy } from './strategy.ts';

const strategy = new SniperStrategy();

await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});
