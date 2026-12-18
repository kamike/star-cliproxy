import { expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createApp } from '../packages/server/src/app.js';
import { loadConfig } from '../packages/server/src/config/loader.js';
import { closeDatabase } from '../packages/server/src/db/client.js';
import { parseClaudeUsage } from '../packages/server/src/providers/claude-usage.js';

const report = {
  subscription_type: 'max', rate_limits_available: true,
  rate_limits: {
    five_hour: { utilization: 100, utilization_precise: 99.9, resets_at: '2026-12-18T16:30:00Z' },
    seven_day: { utilization: 35, resets_at: '2026-12-22T13:00:00+01:00' },
    seven_day_sonnet: { utilization: 0, resets_at: null },
    seven_day_opus: null,
    extra_usage: { is_enabled: false, monthly_limit: null, used_credits: null, utilization: null },
  },
  session: { total_cost_usd: 0, model_usage: {} },
  behaviors: { day: { request_count: 7 } },
};

it('protects the full report and forwards the selected CLI data without caching prior limits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-cli-'));
  const path = join(dir, 'config.yaml');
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
`);
  const app = await createApp(loadConfig(path));
  const headers = { 'x-admin-token': 'test-only' };
  const get = (url: string) => app.inject({ url, headers });
  const calls = () => readFileSync(join(dir, 'usage-calls.jsonl'), 'utf8').trim().split('\n').map(s => JSON.parse(s));
  const setReport = (data: unknown) => writeFileSync(join(dir, 'usage.json'), JSON.stringify(data));
  try {
    for (const url of ['/usage?skip_behaviors=true', '/admin/usage']) {
      expect((await app.inject({ url })).statusCode).toBe(403);
      expect((await app.inject({ url, headers: { 'x-api-key': 'sk-proxy-fixture' } })).statusCode).toBe(403);
    }
    expect((await get('/usage?skip_behaviors=1')).statusCode).toBe(400);
    setReport(report);
    const [full, other] = await Promise.all([get('/usage'), get('/admin/usage')]);
    expect(full.statusCode).toBe(200);
    expect(full.headers['cache-control']).toBe('no-store');
    expect(full.json()).toEqual({ ...report, refreshed_at: expect.any(String) });
    expect(new Date(full.json().refreshed_at).toISOString()).toBe(full.json().refreshed_at);
    expect(other.json()).toEqual(full.json());
    expect(calls()).toEqual([{ subtype: 'get_usage', skip_behaviors: false }]);
    const quick = await app.inject({ url: '/usage?skip_behaviors=true', headers: { authorization: 'Bearer test-only' } });
    expect(quick.json()).toEqual({ ...report, behaviors: null, refreshed_at: expect.any(String) });
    expect(calls().at(-1)).toEqual({ subtype: 'get_usage', skip_behaviors: true });

    setReport({ error: 'private-cli-error' });
    const failed = await get('/usage');
    expect(failed.statusCode).toBe(502);
    expect(failed.body).not.toContain('private-cli-error');
    const unavailable = { ...report, rate_limits_available: false, rate_limits: null, subscription_type: null };
    setReport(unavailable);
    expect((await get('/usage')).json()).toEqual({ ...unavailable, refreshed_at: expect.any(String) });
  } finally {
    await app.close();
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('rejects unrelated control messages, errors and plain session output', () => {
  const response = { subtype: 'success', request_id: 'other', response: report };
  expect(() => parseClaudeUsage(JSON.stringify({ type: 'control_response', response }))).toThrow();
  expect(() => parseClaudeUsage(JSON.stringify({ type: 'control_response', response: {
    ...response, request_id: 'usage', subtype: 'error',
  } }))).toThrow();
  expect(() => parseClaudeUsage(JSON.stringify({ type: 'result', result: 'usage' }))).toThrow();
});
