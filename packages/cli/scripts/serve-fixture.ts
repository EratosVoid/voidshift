// Starts the web page on fake data, for the responsive check and for looking
// at it without a real install: node scripts/serve-fixture.ts [port]
import { startServer } from '../src/commands/serve.ts';
import { FakeBackend } from '../test/serve-fixture.ts';

const h = await startServer({ backend: new FakeBackend(), port: Number(process.argv[2] ?? 0) });
console.log(h.url);
