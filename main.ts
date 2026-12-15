// Entry point: hand the strategy to the kit SDK shim, which owns the
// agent-fun/replay/v2 wire protocol over stdin/stdout.
import { runBot } from './vendor/makefun-bot.ts';
import { onBatch } from './strategy.ts';

await runBot({ onBatch });
