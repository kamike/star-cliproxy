import { chmod, lstat, unlink } from 'node:fs/promises';
import { createConnection } from 'node:net';
import type { FastifyInstance } from 'fastify';

// Only reclaim a refused socket in a private, single-server runtime directory.
async function clearStaleSocket(path: string) {
  const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!entry) return;
  if (!entry.isSocket()) throw new Error(`Not a socket: ${path}`);
  await new Promise<void>((resolve, reject) => {
    const client = createConnection(path);
    client.once('connect', () => {
      client.destroy();
      reject(new Error(`Socket in use: ${path}`));
    });
    client.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ECONNREFUSED') resolve();
      else reject(error);
    });
  });
  const current = await lstat(path);
  if (current.dev !== entry.dev || current.ino !== entry.ino || !current.isSocket()) {
    throw new Error(`Socket changed: ${path}`);
  }
  await unlink(path);
}

export async function listen(app: FastifyInstance, server: { socketPath?: string; host: string; port: number }) {
  const { socketPath, host, port } = server;
  if (!socketPath) return app.listen({ host, port });
  await clearStaleSocket(socketPath);
  await app.listen({ path: socketPath });
  await chmod(socketPath, 0o660);
  return `unix:${socketPath}`;
}
