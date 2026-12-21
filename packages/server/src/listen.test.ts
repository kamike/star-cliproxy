import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { listen } from './listen.js';
import { rawConfigSchema } from './config/schema.js';

const tcp = { host: '127.0.0.1', port: 0 };

it('keeps TCP when socket_path is absent', async () => {
  const app = Fastify();
  try {
    await listen(app, tcp);
    expect(app.server.address()).toMatchObject({ address: tcp.host });
  } finally { await app.close(); }
});

it('rejects invalid socket paths rather than falling back to TCP', () => {
  for (const socket_path of [null, '', 'relative', '/' + '界'.repeat(40)]) {
    expect(rawConfigSchema.safeParse({ server: { socket_path } }).success).toBe(false);
  }
});

it.skipIf(process.platform === 'win32')('binds only the socket and protects live sockets and files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'star-'));
  const socketPath = join(dir, 'api.sock');
  const options = { ...tcp, socketPath };
  const app = Fastify();
  const other = Fastify();
  try {
    await listen(app, options);
    expect(app.server.address()).toBe(socketPath);
    expect((await stat(socketPath)).mode & 0o777).toBe(0o660);
    await expect(listen(other, options)).rejects.toThrow('Socket in use');
    await app.close();
    await writeFile(socketPath, 'keep');
    await expect(listen(other, options)).rejects.toThrow('Not a socket');
  } finally {
    await app.close();
    await other.close();
    await rm(dir, { recursive: true, force: true });
  }
});
