import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { RateLimiter } from '../../middleware/rate-limiter.js';
import { AttachmentError, validateAttachment } from '../../services/claude-attachments.js';
import type { AttachmentStore } from '../../services/attachment-store.js';

type Authenticated = FastifyRequest & {
  apiKeyId?: string;
  apiKeyRateLimits?: { rpm?: number | null; rpd?: number | null };
};

const error = (message: string, type = 'invalid_request_error') => ({ type: 'error', error: { type, message } });
const missing = error('Unknown or expired file.', 'not_found_error');

export function registerFileRoutes(app: FastifyInstance, store: AttachmentStore, limiter: RateLimiter) {
  app.register(async files => {
    const timer = setInterval(() => store.sweep(), 60_000);
    timer.unref();
    files.addHook('onClose', async () => {
      clearInterval(timer);
      store.clear();
    });
    files.addHook('onRequest', async (request: Authenticated, reply) => {
      if (!request.apiKeyId) return reply.code(401).send(error('Missing API key.', 'authentication_error'));
      const rate = limiter.checkGlobalAndKey(request.apiKeyId, request.apiKeyRateLimits);
      if (!rate.allowed) return reply.header('Retry-After', rate.retryAfterSeconds ?? 30)
        .code(429).send(error('Rate limit exceeded.', 'rate_limit_error'));
      reply.header('Cache-Control', 'no-store');
    });

    // Fastify enforces bodyLimit before the native multipart decoder runs.
    files.addContentTypeParser('multipart/form-data', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
    files.post('/v1/files', async (request: Authenticated, reply) => {
      try {
        if (!Buffer.isBuffer(request.body)) throw new AttachmentError('Use multipart/form-data.');
        const form = await new Response(request.body, {
          headers: { 'content-type': request.headers['content-type']! },
        }).formData();
        const [file, ...rest] = form.getAll('file');
        if (!file || typeof file === 'string' || rest.length || !file.name || file.name.length > 255) {
          throw new AttachmentError('Expected one named file.');
        }
        const data = validateAttachment(file.type, Buffer.from(await file.arrayBuffer()), file.name);
        const metadata = store.add(request.apiKeyId!, file.name, data);
        if (!metadata) return reply.code(429).send(error('Temporary file quota exceeded.', 'rate_limit_error'));
        return metadata;
      } catch (err) {
        return reply.code(400).send(error(err instanceof AttachmentError ? err.message : 'Invalid multipart upload.'));
      }
    });
    files.get<{ Params: {id: string} }>('/v1/files/:id', async (request, reply) => {
      const file = store.get((request as Authenticated).apiKeyId!, request.params.id);
      return file?.metadata ?? reply.code(404).send(missing);
    });
    files.delete<{ Params: {id: string} }>('/v1/files/:id', async (request, reply) => {
      if (!store.delete((request as Authenticated).apiKeyId!, request.params.id)) return reply.code(404).send(missing);
      return { id: request.params.id, type: 'file_deleted' };
    });
  });
}
