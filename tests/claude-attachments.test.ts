import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AttachmentStore } from '../packages/server/src/services/attachment-store.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createApp } from '../packages/server/src/app.js';
import { loadConfig } from '../packages/server/src/config/loader.js';
import { closeDatabase } from '../packages/server/src/db/client.js';

const dir = mkdtempSync(join(tmpdir(), 'star-attachments-'));
const headers = { 'x-api-key': 'sk-proxy-attachments' };
const model = 'claude-sonnet-4-6';
let app: Awaited<ReturnType<typeof createApp>>;
beforeAll(async () => {
  const path = join(dir, 'config.yaml');
  writeFileSync(path, `
routing_mode: claude-cli
auth:
  admin_token: fixture-only
  initial_keys: [{key: sk-proxy-attachments}, {key: sk-proxy-another}]
providers:
  claude:
    mode: cli
    cli_path: ${resolve('tests/fixtures/claude.cjs')}
    working_dir: ${dir}
rate_limits:
  global: {rpm: 500}
  per_provider: {claude: {rpm: 500}}
`);
  app = await createApp(loadConfig(path));
  await app.ready();
});
afterAll(async () => {
  await app?.close();
  closeDatabase();
  rmSync(dir, { recursive: true, force: true });
});

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
const digest = (data: string) => createHash('sha256').update(Buffer.from(data, 'base64')).digest('hex');
const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } };
const expected = ['image', 'base64', 'image/png', digest(png)];
const text = { type: 'text', text: '看看' };
function send(content: unknown[], url = '/v1/messages', stream = false, key = headers) {
  const messages = [{ role: 'user', content }];
  return app.inject({ method: 'POST', url, headers: key, payload: {
    model, max_tokens: 100, stream, ...(url === '/v1/responses' ? { input: messages } : { messages }),
  } });
}

describe('phase 1 images', () => {
  it('preserves bytes and ordering across multiple images in one stdin event', async () => {
    const response = await send([image, text, image]);
    expect(response.statusCode, response.body).toBe(200);
    expect(JSON.parse(response.json().content[0].text)).toEqual([expected, text.text, expected]);
  });
  it.each(['/v1/messages', '/v1/chat/completions', '/v1/responses'])('supports SSE at %s', async url => {
    const data = 'data:image/png;base64,' + png;
    const part = url.endsWith('responses') ? { type: 'input_image', image_url: data }
      : url.endsWith('messages') ? image : { type: 'image_url', image_url: { url: data } };
    const response = await send([part], url, true);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.body).toContain(digest(png));
    expect(response.body).not.toContain(png);
  });
  it('rejects attachments in assistant history and malformed mixed input', async () => {
    const result = await app.inject({ method:'POST', url:'/v1/messages', headers, payload:{
      model, max_tokens:100, messages:[{role:'assistant',content:[image]}, {role:'user',content:'read'}],
    } });
    expect(result.statusCode).toBe(400);
    expect((await send([image, null])).statusCode).toBe(400);
  });
  it('includes previous turns without replaying them as separate requests', async () => {
    const response = await app.inject({ url: '/v1/messages', method: 'POST', headers, payload: {
      model, max_tokens: 100, messages: [
        {role:'user', content:[image]}, {role:'assistant', content:'seen'}, {role:'user', content:'again'},
      ],
    } });
    expect(JSON.parse(response.json().content[0].text)).toEqual([
      '<|user|> ', expected, '\n\n<|assistant|> ', 'seen', '\n\n<|user|> ', 'again',
    ]);
  });
  it('rejects malformed data, mislabeled bytes and excessive image counts before SSE', async () => {
    for (const data of ['***', 'YWJj', '']) {
      expect((await send([{...image, source:{...image.source, data}}], '/v1/messages', true)).statusCode).toBe(400);
    }
    expect((await send(Array(21).fill(image))).statusCode).toBe(400);
  });
});

const pdf = Buffer.from('%PDF-1.4\n%%EOF').toString('base64');
const document = { type: 'document', source: { type:'base64', media_type:'application/pdf', data:pdf } };
describe('phase 2 documents and URLs', () => {
  it('keeps PDF bytes and expands UTF-8 text with images', async () => {
    const note = {type:'document', source:{type:'text', media_type:'text/plain', data:'# 摘要'}};
    const response = await send([document, note, image]);
    expect(JSON.parse(response.json().content[0].text)).toEqual([
      ['document', 'base64', 'application/pdf', digest(pdf)], '# 摘要', expected,
    ]);
  });
  it('accepts OpenAI file and input_file with inline PDF and source code', async () => {
    const res = await send([{type:'file', file:{file_data:'data:application/pdf;base64,' + pdf}}], '/v1/chat/completions');
    expect(res.body).toContain(digest(pdf));
    const data = Buffer.from('print(42)').toString('base64');
    const result = await send([{type:'input_file',filename:'test.py', file_data:data}], '/v1/responses');
    expect(result.body).toContain('print(42)');
  });
  it('enforces limits across multiple inline PDFs before starting a stream', async () => {
    const source = { ...document.source, data: Buffer.from('%PDF-' + 'x'.repeat(1024 * 1024)).toString('base64') };
    const response = await send(Array(10).fill({type:'document', source}), '/v1/messages', true);
    expect(response.statusCode).toBe(400);
    expect(response.body).toContain('Combined attachments');
  });
  it('rejects non-UTF-8, oversized prompts, unsupported formats and mislabeled PDFs', async () => {
    for (const source of [
      {type:'base64', media_type:'text/plain', data:'/w=='},
      {type:'text', data:'x'.repeat(250001)},
      {type:'base64', media_type:'application/zip', data:pdf},
      {...document.source, data:png},
    ]) expect((await send([{type:'document', source}])).statusCode).toBe(400);
  });
  it('rejects local paths, IPs, non-HTTPS and unlisted hosts without exposing the URL', async () => {
    for (const url of ['file:///etc/hosts', 'https://127.0.0.1', 'https://[::1]', 'http://a.invalid', 'https://a.invalid/?secret']) {
      const response = await send([{type:'image', source:{type:'url',url}}]);
      expect(response.statusCode).toBe(400);
      expect(response.body).not.toContain(url);
    }
  });
});

describe('phase 3 reusable files', () => {
  const other = {'x-api-key':'sk-proxy-another'};
  const upload = async (key: Record<string,string> = headers, mime = 'image/png', data = png) => {
    const form = new FormData();
    form.append('file', new Blob([Buffer.from(data, 'base64')], {type:mime}), 'sample.png');
    const req = new Response(form);
    return app.inject({ method:'POST', url:'/v1/files', headers:{
      ...key, 'content-type':req.headers.get('content-type')!,
    }, payload:Buffer.from(await req.arrayBuffer()) });
  };
  it('isolates file metadata, content and deletion by authenticated key', async () => {
    const response = await upload();
    expect(response.statusCode, response.body).toBe(200);
    const {id} = response.json();
    expect(id).toMatch(/^file_/);
    const url = '/v1/files/' + id;
    const part = {type:'image', source:{type:'file', file_id:id}};
    expect((await app.inject({url,headers})).json()).toMatchObject({id, filename:'sample.png', mime_type:'image/png'});
    expect((await app.inject({url,headers:other})).statusCode).toBe(404);
    expect((await app.inject({url,headers:other,method:'DELETE'})).statusCode).toBe(404);
    expect((await send([part], '/v1/messages', false, other)).statusCode).toBe(400);
    expect((await send([part])).body).toContain(digest(png));
    expect((await send([{type:'input_image',file_id:id}], '/v1/responses')).body).toContain(digest(png));
    expect((await app.inject({url,headers,method:'DELETE'})).json()).toEqual({id,type:'file_deleted'});
    expect((await send([part])).statusCode).toBe(400);
  });
  it('rejects unauthenticated uploads, forged types and invalid multipart', async () => {
    expect((await upload({})).statusCode).toBe(401);
    expect((await upload(headers, 'image/png', pdf)).statusCode).toBe(400);
    expect((await app.inject({method:'POST',url:'/v1/files',headers,payload:{}})).statusCode).toBe(400);
  });
  it('resolves a PDF by ID across messages and chat completions', async () => {
    const file_id = (await upload(headers, 'application/pdf', pdf)).json().id;
    expect((await send([{type:'document', source:{type:'file',file_id}}])).body).toContain(digest(pdf));
    expect((await send([{type:'file', file:{file_id}}], '/v1/chat/completions')).body).toContain(digest(pdf));
  });
  it('bounds per-key memory use and expires files without waiting for a sweep', () => {
    const store = new AttachmentStore();
    const file = {mime:'text/plain',bytes:Buffer.from('hello')};
    const first = store.add('owner', 'a', file)!;
    for (let i = 1; i < 32; i++) expect(store.add('owner', 'a', file)).toBeDefined();
    expect(store.add('owner', 'a', file)).toBeUndefined();
    expect(store.add('other', 'a', file)).toBeDefined();
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(first.expires_at) + 1000);
    try {
      expect(store.get('owner', first.id)).toBeUndefined();
      store.sweep();
      expect(store.add('owner', 'a', file)).toBeDefined();
    } finally {
      now.mockRestore();
    }
  });
});
