import { afterEach, expect, it, vi } from 'vitest';
import { PassThrough } from 'node:stream';
import { downloadAttachment } from '../packages/server/src/services/attachment-url.js';

const mock = vi.hoisted(() => ({ address: '93.184.216.34', status: 200 }));
vi.mock('node:dns', () => ({
  lookup: (_host: string, _opts: unknown, cb: Function) => cb(null, [{address:mock.address, family:4}]),
}));
vi.mock('node:https', () => ({
  request(url: URL, opts: any, receive: Function) {
    const req = new PassThrough();
    queueMicrotask(() => opts.lookup(url.hostname, {}, (err: Error | null, ip: string) => {
      if (err) return req.destroy(err);
      expect(ip).toBe(mock.address);
      const stream = Object.assign(new PassThrough(), { statusCode: mock.status, headers: {'content-type':'image/png', location:'https://other.invalid'} });
      receive(stream);
      stream.end('binary');
    }));
    return req;
  },
}));
afterEach(() => vi.unstubAllEnvs());
it('pins public DNS at connect time, blocks private DNS and never follows redirects', async () => {
  vi.stubEnv('CLAUDE_ATTACHMENT_HOSTS', 'cdn.example.org');
  const fetch = () => downloadAttachment('https://cdn.example.org/file', Date.now() + 1000);
  await expect(fetch()).resolves.toEqual({mime:'image/png', bytes:Buffer.from('binary')});
  mock.status = 302;
  await expect(fetch()).rejects.toThrow('redirects');
  mock.status = 200;
  for (mock.address of ['10.0.0.1', '127.0.0.1', '169.254.169.254', '192.168.1.1']) {
    await expect(fetch()).rejects.toThrow('private');
  }
});
