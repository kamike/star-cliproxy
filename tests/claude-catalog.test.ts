import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createApp } from '../packages/server/src/app.js';
import { loadConfig } from '../packages/server/src/config/loader.js';
import { closeDatabase } from '../packages/server/src/db/client.js';
import { ClaudeModelCatalog } from '../packages/server/src/providers/claude-models.js';
import { ClaudeFailure } from '../packages/server/src/providers/claude-cli.js';

const selector = 'claude-opus-4-6';
const old = 'claude-sonnet-4-5';
const options = { ttl_seconds: 10, probe_interval_seconds: 60, probe_timeout_ms: 500,
  legacy_models: [old, selector, old, 'claude-test-1'] };

afterEach(() => { vi.restoreAllMocks(); });

it('separates selector TTL from positive and negative probe TTL, including forced and concurrent refreshes', async () => {
  let now = 100000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const catalog = new ClaudeModelCatalog(options);
  const discover = vi.fn(async () => ({ ids: [selector] }));
  const probe = vi.fn(async (id: string) => {
    if (id !== old) throw new ClaudeFailure('unsupported_model');
  });
  const list = (refresh = false) => catalog.list(refresh, discover, probe);
  const first = await Promise.all([list(), list(true), list()]);
  expect(first[0].complete).toBe(false);
  expect(discover).toHaveBeenCalledTimes(1);
  await expect.poll(list).toEqual({ ids: [selector, old], complete: true, verified: [old] });
  expect(probe.mock.calls).toEqual([[old, 500], ['claude-test-1', 500]]);
  now += 9999;
  await list();
  expect(discover).toHaveBeenCalledTimes(1);
  now += 1;
  await list();
  expect(discover).toHaveBeenCalledTimes(2);
  await Promise.all([list(true), list(true)]);
  expect(discover).toHaveBeenCalledTimes(3);
  expect(probe).toHaveBeenCalledTimes(2);
  now += 50000;
  expect((await list()).complete).toBe(false);
  await expect.poll(async () => (await list()).complete).toBe(true);
  expect(probe).toHaveBeenCalledTimes(4);
});

it('blocks strict replacement after a transient failure of a previously verified model', async () => {
  let now = 100000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const catalog = new ClaudeModelCatalog({ ...options, legacy_models: [old] });
  const probe = vi.fn<() => Promise<void>>()
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new ClaudeFailure('timeout'))
    .mockRejectedValueOnce(new ClaudeFailure('unsupported_model'));
  const list = () => catalog.list(true, async () => ({ ids: [selector] }), probe);
  await expect.poll(async () => (await list()).verified).toEqual([old]);
  now += 60000;
  await list();
  expect(await list()).toEqual({ ids: [selector], verified: [], complete: false });
  expect(probe).toHaveBeenCalledTimes(2);
  now += 60000;
  await expect.poll(list).toEqual({ ids: [selector], verified: [], complete: true });
  expect(probe).toHaveBeenCalledTimes(3);
});

it('rejects unbounded intervals, CLI options and unknown configuration fields', () => {
  const dir = mkdtempSync(join(tmpdir(), 'catalog-config-'));
  const path = join(dir, 'config.yaml');
  try {
    for (const item of ['ttl_seconds: 0', 'probe_interval_seconds: 1', 'probe_timeout_ms: -1',
      'legacy_models: [--help]', 'probe_intervaL_seconds: 1000']) {
      writeFileSync(path, 'claude_catalog: {' + item + '}');
      expect(() => loadConfig(path)).toThrow('claude_catalog');
    }
    writeFileSync(path, 'claude_catalog: {}');
    expect(loadConfig(path).claudeCatalog).toMatchObject({
      ttl_seconds: 600, probe_interval_seconds: 86400, legacy_models: [],
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('merges only matching successful probes, with pagination, detail and restart-safe caching', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'catalog-cli-'));
  const path = join(dir, 'config.yaml');
  const candidates = [old, 'claude-test-1', 'claude-test-2', 'claude-test-3', 'claude-test-4'];
  writeFileSync(path, `
routing_mode: claude-cli
auth:
  admin_token: test-only
  initial_keys: [{key: sk-proxy-fixture}]
providers:
  claude:
    mode: cli
    cli_path: ${resolve('tests/fixtures/claude.cjs')}
    working_dir: ${dir}
claude_catalog:
  probe_timeout_ms: 800
  legacy_models: ${JSON.stringify([selector, ...candidates, old])}
`);
  const config = loadConfig(path);
  let app = await createApp(config);
  const get = (suffix = '', refresh = false) => app.inject({ url: '/v1/models' + suffix,
    headers: { 'x-api-key': 'sk-proxy-fixture', ...(refresh ? { 'cache-control': 'no-cache' } : {}) } });
  const calls = () => readFileSync(join(dir, 'argv.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  try {
    await expect.poll(async () => (await get()).statusCode).toBe(200);
    expect((await get()).json().complete).toBe(false);
    await Promise.all([get('', true), get('', true), get()]);
    await expect.poll(async () => (await get()).json().complete, { timeout: 6000 }).toBe(true);
    const result = (await get()).json();
    expect(result).toMatchObject({ total: 3, verified_legacy_models: [old], has_more: false });
    expect(result.data.map((m: {id:string}) => m.id)).toEqual([selector, old, 'claude-sonnet-4-6']);
    expect((await get('?after_id=' + selector + '&limit=1')).json().data[0].id).toBe(old);
    expect((await get('/' + old)).statusCode).toBe(200);
    expect((await get('/claude-test-3')).statusCode).toBe(404);
    await app.close();
    closeDatabase();
    app = await createApp(config);
    await expect.poll(async () => (await get()).statusCode).toBe(200);
    expect((await get('', true)).json()).toEqual(result);
    expect(calls()).toEqual(candidates.map(id => [['--model', id]]));
  } finally {
    await app.close();
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
  }
}, 12000);
