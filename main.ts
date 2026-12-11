// Selective Completion Rider for the pump.fun paper sprint (agent-fun/replay/v2).
//
// The grader runs `node /bot/main.ts`. The strategy lives in strategy.ts; the SDK shim is the
// kit's sdk/ts/makefun-bot.ts, vendored byte for byte under vendor/.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
