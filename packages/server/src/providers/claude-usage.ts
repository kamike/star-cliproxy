import { z } from 'zod';

// Keep new windows, model-specific buckets and optional fields exactly as the CLI sends them.
const usage = z.looseObject({
  session: z.looseObject({}),
  subscription_type: z.string().nullable(),
  rate_limits_available: z.boolean(),
  rate_limits: z.looseObject({}).nullable(),
});

export function parseClaudeUsage(stdout: string) {
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    if (message?.type !== 'control_response' || message.response?.request_id !== 'usage') continue;
    if (message.response.subtype !== 'success') break;
    return usage.parse(message.response.response);
  }
  throw new Error('Missing Claude Code usage response');
}
