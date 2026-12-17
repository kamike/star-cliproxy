import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { AppConfig } from '@star-cliproxy/shared';
import { eq } from 'drizzle-orm';
import { getDatabase } from '../db/client.js';
import { settings } from '../db/schema.js';
import { ClaudeFailure } from './claude-cli.js';
import { isClaudeModelId } from '../services/router.js';

// Recent CLI versions include resolvedModel even with older SDK typings.
// A partial list would silently remove models during strict whitelist replacement.
export function resolveClaudeModels(rows: unknown): string[] {
  if (!Array.isArray(rows) || !rows.length) throw new Error('Empty Claude Code catalog');
  const ids = new Set<string>();
  for (const row of rows) {
    const id = row?.resolvedModel ?? row?.value;
    if (!isClaudeModelId(id)) throw new Error('Unresolved Claude Code model');
    ids.add(id);
  }
  return [...ids].sort();
}

export async function discoverClaudeModels(
  cliPath: string, cwd: string, env: NodeJS.ProcessEnv,
): Promise<{ ids: string[]; scope?: string }> {
  const { query } = await import('@anthropic-ai/claude-agent-sdk');
  const abortController = new AbortController();
  // Keep SDK control input open for initialization without sending any user turn.
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  async function* input() { await done; }
  const session = query({
    prompt: input(),
    options: {
      pathToClaudeCodeExecutable: cliPath, cwd, env, abortController,
      persistSession: false, tools: [], strictMcpConfig: true,
    },
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error('Claude Code discovery timed out'));
        abortController.abort();
      }, 15_000);
    });
    const { models, account } = await Promise.race([session.initializationResult(), timeout]);
    // API-key profiles may omit account.email. Scope these to the local profile
    // and invalidate when its settings change. Never store credentials or email.
    const profile = join(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json');
    const modified = statSync(profile, { throwIfNoEntry: false })?.mtimeMs;
    const scope = account?.email || modified ? createHash('sha256').update(JSON.stringify([
      cliPath, cwd, profile, modified, env.ANTHROPIC_BASE_URL, env.ANTHROPIC_API_KEY,
      env.ANTHROPIC_AUTH_TOKEN, account?.apiProvider, account?.email,
      account?.organization, account?.subscriptionType,
    ])).digest('hex') : undefined;
    return { ids: resolveClaudeModels(models), scope };
  } finally {
    clearTimeout(timer);
    finish();
    session.close();
  }
}

type Selector = Awaited<ReturnType<typeof discoverClaudeModels>>;
type Probe = {
  checked: number;
  status: 'verified' | ClaudeFailure['category'];
  uncertain?: boolean;
};
export interface ClaudeCatalogResult {
  ids: string[];
  verified: string[];
  complete: boolean;
}

export class ClaudeModelCatalog {
  private current?: Selector & { expires: number };
  private loading?: Promise<Selector>;
  private checks = new Map<string, Probe>();
  private checking?: Promise<void>;
  private stopped = false;

  constructor(private readonly config: AppConfig['claudeCatalog']) {}

  private async select(discover: () => Promise<Selector>, refresh: boolean) {
    if (this.loading) return this.loading;
    if (!refresh && this.current && Date.now() < this.current.expires) return this.current;
    return this.loading = discover().then(selector => {
      this.current = { ...selector, expires: Date.now() + (this.config?.ttl_seconds ?? 600) * 1000 };
      return selector;
    }).catch(error => {
      this.current = undefined;
      throw error;
    }).finally(() => { this.loading = undefined; });
  }

  private async load(key: string, persist: boolean) {
    if (this.checks.has(key) || !persist) return;
    const [row] = await getDatabase().select().from(settings).where(eq(settings.key, key));
    if (row) {
      const record: Probe = JSON.parse(row.value);
      if (Number.isSafeInteger(record.checked) && record.checked <= Date.now()) this.checks.set(key, record);
    }
  }

  async list(refresh: boolean, discover: () => Promise<Selector>,
    probe: (id: string, timeout: number) => Promise<void>): Promise<ClaudeCatalogResult> {
    const { ids, scope } = await this.select(discover, refresh);
    const config = this.config;
    if (!config?.legacy_models.length) return { ids, verified: [], complete: true };
    const candidates = [...new Set(config.legacy_models)].filter(id => !ids.includes(id));
    const key = (id: string) => 'claude-probe:' + (scope ?? 'local') + ':' + id;
    await Promise.all(candidates.map(id => this.load(key(id), !!scope)));
    const interval = config.probe_interval_seconds * 1000;
    const due = (id: string) => {
      const check = this.checks.get(key(id));
      return !check || Date.now() - check.checked >= interval;
    };

    // Do not hold HTTP clients open while slow CLI calls run. A partial list
    // must never be advertised as a complete replacement for a whitelist.
    if (!this.checking && !this.stopped && candidates.some(due)) {
      const run = async () => {
        for (const id of candidates) {
          if (this.stopped || !this.current || this.current.scope !== scope) break;
          if (this.current.ids.includes(id) || !due(id)) continue;
          let status: Probe['status'] = 'verified';
          try {
            await probe(id, config.probe_timeout_ms);
          } catch (error) {
            status = error instanceof ClaudeFailure ? error.category : 'cli_error';
          }
          if (this.stopped) break;
          // A transient failure cannot safely revoke a previously verified ID
          // during strict sync. Keep it out of data until it is revalidated.
          const previous = this.checks.get(key(id));
          const uncertain = (previous?.status === 'verified' || previous?.uncertain === true)
            && status !== 'verified' && status !== 'unsupported_model' && status !== 'permission_denied';
          const record = { status, checked: Date.now(), uncertain };
          this.checks.set(key(id), record);
          if (scope) {
            const entry = { value: JSON.stringify(record), updatedAt: new Date().toISOString() };
            await getDatabase().insert(settings).values({ key: key(id), ...entry })
              .onConflictDoUpdate({ target: settings.key, set: entry });
          }
        }
      };
      this.checking = run().catch(() => console.warn('Claude model probe cache unavailable'))
        .finally(() => { this.checking = undefined; });
    }
    const verified = candidates.filter(id => !due(id) && this.checks.get(key(id))?.status === 'verified');
    const complete = !candidates.some(id => due(id) || this.checks.get(key(id))?.uncertain);
    return { ids: [...ids, ...verified].sort(), verified, complete };
  }

  stop() { this.stopped = true; }
}
