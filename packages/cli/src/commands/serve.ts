import { readFileSync } from 'node:fs';
import { createBackend } from '../serve/backend.ts';
import { createServeServer, type Backend } from '../serve/server.ts';
import { parseFlags } from './args.ts';
import { usages } from './help.ts';

export const DEFAULT_PORT = 4790;

// The page ships next to this code, in src and in dist alike.
export const loadPage = () => readFileSync(new URL('../serve/page.html', import.meta.url), 'utf8');

export interface ServeHandle {
  url: string;
  port: number;
  close(): Promise<void>;
}

// Starts the server on loopback only. `port` 0 picks a free one.
export function startServer(o: { backend: Backend; port: number; hostNames?: string[]; page?: string }): Promise<ServeHandle> {
  const server = createServeServer({ backend: o.backend, page: o.page ?? loadPage(), hostNames: o.hostNames });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(o.port, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      resolve({
        url: `http://127.0.0.1:${port}/`,
        port,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections();
          }),
      });
    });
  });
}

export async function serve(args: string[]): Promise<number> {
  const parsed = parseFlags(args, { port: { type: 'string' }, 'host-name': { type: 'string', multiple: true } }, usages.serve!);
  if (!parsed) return 2;
  if (parsed.values.help) {
    console.log(usages.serve);
    return 0;
  }
  const port = parsed.values.port === undefined ? DEFAULT_PORT : Number(parsed.values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535 || parsed.positionals.length) {
    console.error(`--port needs a number from 0 to 65535.\n\n${usages.serve}`);
    return 2;
  }
  const hostNames = ((parsed.values['host-name'] as unknown as string[] | undefined) ?? []).flatMap((h) => h.split(',')).map((h) => h.trim()).filter(Boolean);
  const bad = hostNames.find((h) => !/^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(h));
  if (bad) {
    console.error(`--host-name wants a name like mac.tail1234.ts.net, not ${bad}.`);
    return 2;
  }
  const backend = createBackend();
  let handle: ServeHandle;
  try {
    handle = await startServer({ backend, port, hostNames });
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    console.error(e.code === 'EADDRINUSE' ? `Port ${port} is in use. Pick another with vsf serve --port N.` : `Could not start: ${e.message}`);
    return 1;
  }
  backend.start();
  console.log(`vsf serve is running at ${handle.url}`);
  console.log(`Over Tailscale: tailscale serve --bg ${handle.port}, then vsf serve --host-name <this-machine>.<your-tailnet>.ts.net`);
  console.log('Press Ctrl+C to stop.');
  await new Promise<void>((resolve) => {
    const stop = () => resolve();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
  backend.close();
  await handle.close();
  return 0;
}
