import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { eq } from 'drizzle-orm';
import type { ModelObject, ModelListResponse } from '@star-cliproxy/shared';
import { getDatabase } from '../../db/client.js';
import { modelMappings } from '../../db/schema.js';

// @anthropic-ai/claude-agent-sdk 0.2.85, sdk.d.ts Options.model examples.
// The CLI has no standalone account catalog command. Never use these for routing.
const candidates = ['claude-sonnet-4-6', 'claude-opus-4-6'].map(id => ({
  id, object: 'model' as const, created: 0, owned_by: 'anthropic',
}));

export function registerModelsRoute(app: FastifyInstance, health?: () => Promise<string>): void {
  if (health) {
    const options = {
      preHandler: async (_request: FastifyRequest, reply: FastifyReply) => {
        reply.header('Cache-Control', 'no-store');
        if (await health() !== 'healthy') {
          return reply.code(503).send({ error: {
            type: 'api_error', code: 'catalog_unavailable',
            message: 'Claude CLI health is unconfirmed. Use the vendor catalog in Sub2API and skip strict sync.',
          } });
        }
        reply.header('X-Model-Catalog', 'candidates; claude-agent-sdk=0.2.85; entitlement=unknown');
      },
    };
    app.get<{ Querystring: { limit?: string; after_id?: string; before_id?: string } }>(
      '/v1/models', options, async ({ query }, reply) => {
        const { limit = '20', after_id, before_id } = query;
        const cursor = after_id ?? before_id;
        const index = candidates.findIndex(m => m.id === cursor);
        if (typeof limit !== 'string' || !/^[1-9]\d{0,3}$/.test(limit) || Number(limit) > 1000
            || (after_id !== undefined && before_id !== undefined) || (cursor !== undefined && index < 0)) {
          return reply.code(400).send({ error: { type: 'invalid_request_error', message: 'Invalid model cursor or limit.' } });
        }
        const page = before_id ? candidates.slice(0, index) : candidates.slice(index + 1);
        const data = before_id ? page.slice(-Number(limit)) : page.slice(0, Number(limit));
        return { object: 'list', data, has_more: page.length > data.length,
          first_id: data.at(0)?.id ?? null, last_id: data.at(-1)?.id ?? null,
          // Sub2API strict replacement requires an authoritative upstream discovery.
          discovery_source: 'official_candidates', catalog: 'candidates', entitlement: 'unknown' };
      });
    app.get<{ Params: { id: string } }>('/v1/models/:id', options, async ({ params }, reply) => {
      const found = candidates.find(m => m.id === params.id);
      if (found) return found;
      return reply.code(404).send({ error: { type: 'not_found_error', code: 'not_in_catalog',
        message: 'Not listed in the Claude candidate catalog. Account access is unknown.' } });
    });
    return;
  }

  // 모델 목록
  app.get('/v1/models', async (_request, reply) => {
    const db = getDatabase();

    const mappings = await db
      .select()
      .from(modelMappings)
      .where(eq(modelMappings.enabled, true));

    // alias 기준 중복 제거 (같은 alias에 여러 provider가 매핑될 수 있음)
    const uniqueAliases = new Map<string, typeof mappings[0]>();
    for (const m of mappings) {
      if (!uniqueAliases.has(m.alias)) {
        uniqueAliases.set(m.alias, m);
      }
    }

    const models: ModelObject[] = Array.from(uniqueAliases.values()).map((m) => ({
      id: m.alias,
      object: 'model' as const,
      created: Math.floor(new Date(m.createdAt).getTime() / 1000),
      owned_by: `cliproxy-${m.provider}`,
    }));

    const response: ModelListResponse = {
      object: 'list',
      data: models,
    };

    return reply.send(response);
  });

  // 단일 모델 조회
  app.get<{ Params: { id: string } }>('/v1/models/:id', async (request, reply) => {
    const db = getDatabase();
    const { id } = request.params;

    const results = await db
      .select()
      .from(modelMappings)
      .where(eq(modelMappings.alias, id))
      .limit(1);

    if (results.length === 0) {
      return reply.status(404).send({
        error: {
          message: `Model "${id}" not found.`,
          type: 'invalid_request_error',
          param: 'model',
          code: 'model_not_found',
        },
      });
    }

    const m = results[0];
    const model: ModelObject = {
      id: m.alias,
      object: 'model',
      created: Math.floor(new Date(m.createdAt).getTime() / 1000),
      owned_by: `cliproxy-${m.provider}`,
    };

    return reply.send(model);
  });
}
