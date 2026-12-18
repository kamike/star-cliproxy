import type { FastifyInstance } from 'fastify';
import { ClaudeProvider } from '../../providers/claude-provider.js';
import type { ProviderRegistry } from '../../providers/provider-registry.js';

export function registerClaudeUsageRoutes(app: FastifyInstance, registry: ProviderRegistry) {
  // Share simultaneous reads only. A later request always asks the CLI again.
  const pending = new Map<boolean, Promise<Record<string, unknown>>>();

  for (const url of ['/usage', '/admin/usage']) {
    app.get<{ Querystring: { skip_behaviors?: string } }>(url, async ({ query }, reply) => {
      reply.header('Cache-Control', 'no-store');
      const { skip_behaviors = 'false' } = query;
      if (skip_behaviors !== 'true' && skip_behaviors !== 'false') {
        return reply.code(400).send({ error: { code: 'invalid_request', message: 'skip_behaviors must be true or false.' } });
      }
      const provider = registry.get('claude');
      if (!(provider instanceof ClaudeProvider) || !provider.getConfig().enabled) {
        return reply.code(503).send({ error: { code: 'claude_unavailable', message: 'Claude Code is disabled.' } });
      }
      const skip = skip_behaviors === 'true';
      try {
        let current = pending.get(skip);
        if (!current) {
          current = provider.getUsage(skip)
            .then(data => ({ ...data, refreshed_at: new Date().toISOString() }))
            .finally(() => pending.delete(skip));
          pending.set(skip, current);
        }
        return await current;
      } catch {
        return reply.code(502).send({ error: {
          code: 'usage_unavailable', message: 'Could not read Claude Code /usage. Check CLI version and login.',
        } });
      }
    });
  }
}
