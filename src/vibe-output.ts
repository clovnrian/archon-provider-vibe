import {
  truncateToolOutput,
  type ProviderChunk,
  type ProviderFailureClass,
  type ProviderStopReason,
  type ResultChunk,
} from '@archon/provider-contract';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';

export const nativeSessionId = z.string().regex(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);

const entryHeader = z.object({ type: z.string() });
const historyEntry = z.object({
  type: z.string(),
  id: z.string().min(1).optional(),
  generationStatus: z.string(),
  outcome: z.object({ type: z.string(), cause: z.string().nullish() }).nullish(),
  role: z.string().optional(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional(),
  title: z.string().optional(),
  detail: z.object({ toolName: z.string().optional(), input: z.json().optional() }).optional(),
  state: z.object({
    status: z.string(),
    error: z.object({ code: z.string().nullish(), message: z.string() }).nullish(),
    reason: z.string().optional(),
    outputText: z.string().optional(),
    output: z.json().optional(),
  }).optional(),
});

export function* mapEntry(raw: unknown, closedTools: Set<string>): Generator<ProviderChunk> {
  // Unknown entry kinds (notices, checkpoints, callbacks) have their own payloads.
  const header = entryHeader.safeParse(raw);
  if (!header.success) throw new Error('Vibe produced an invalid history entry.');
  if (header.data.type !== 'message' && header.data.type !== 'effect') return;

  const parsed = historyEntry.safeParse(raw);
  if (!parsed.success) throw new Error('Vibe produced an invalid message or tool entry.');
  const entry = parsed.data;
  if (entry.generationStatus !== 'completed') return;

  if (entry.type === 'message') {
    if (entry.role !== 'assistant') return;
    if (entry.outcome?.type === 'discarded' && entry.outcome.cause !== 'interrupt') return;
    const text = entry.content?.flatMap(block => block.type === 'text' ? [block.text ?? ''] : []).join('\n\n');
    if (text?.trim()) yield { type: 'agent_message_chunk', text };
    return;
  }

  const { id, state, detail, title } = entry;
  if (!id || !state) throw new Error('Vibe produced a tool entry without an ID or state.');
  if (closedTools.has(id)) return;
  const refused = state.status === 'failed' && state.error?.code === 'tool_denied';
  const status = state.status === 'skipped' ? 'cancelled' : state.status;
  if (status !== 'completed' && status !== 'failed' && status !== 'cancelled') return;

  closedTools.add(id);
  const output = state.outputText || state.error?.message || state.reason ||
    (state.output == null ? undefined : typeof state.output === 'string' ? state.output : JSON.stringify(state.output));
  yield {
    type: 'tool_call', toolCallId: id, name: detail?.toolName ?? title ?? 'Vibe tool',
    title, rawInput: detail?.input,
  };
  yield {
    type: 'tool_call_update', toolCallId: id, status,
    ...(refused ? { refused: true } : {}),
    ...(output === undefined ? {} : truncateToolOutput(output)),
  };
}

const outcomes = {
  finished: 0,
  usage_error: 1,
  config_error: 1,
  infrastructure_failure: 2,
  turn_limit: 3,
  token_limit: 3,
  price_limit: 3,
  deadline: 3,
  terminated: 3,
  length: 3,
  refusal: 3,
  aborted: 4,
} as const;

const integer = z.number().int().nonnegative();
const exportSchema = z.object({
  schema_version: z.literal(1),
  vibe_version: z.string(),
  session_id: nativeSessionId.nullable(),
  outcome: z.enum(Object.keys(outcomes) as (keyof typeof outcomes)[]),
  exit_code: integer,
  error: z.object({ code: z.string().nullable() }).nullish(),
  usage: z.object({
    input_tokens: integer, output_tokens: integer, total_tokens: integer, cached_input_tokens: integer,
  }).nullish(),
  cost_usd: z.number().nonnegative().nullish(),
});

type RunExport = z.infer<typeof exportSchema>;

export async function readRunExport(
  path: string, exitCode: number, cliVersion: string,
): Promise<RunExport> {
  let exported: unknown;
  try {
    exported = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    throw new Error('Vibe did not write a readable run export.');
  }
  const parsed = exportSchema.safeParse(exported);
  if (
    !parsed.success || parsed.data.vibe_version !== cliVersion ||
    parsed.data.exit_code !== exitCode || outcomes[parsed.data.outcome] !== exitCode
  ) {
    throw new Error('Vibe run export does not match the supported format or process exit.');
  }
  return parsed.data;
}

const errorClasses = {
  invalid_api_key: 'auth',
  sign_in_expired: 'auth',
  invalid_model: 'misconfigured',
  pricing_unavailable: 'misconfigured',
  rate_limit: 'rate_limited',
  usage_limit: 'quota_exhausted',
  incomplete_stream: 'transient',
  credential_unavailable: 'transient',
} as const satisfies Record<string, ProviderFailureClass>;

const stopReasons: Partial<Record<RunExport['outcome'], ProviderStopReason>> = {
  finished: 'end_turn',
  token_limit: 'max_tokens',
  turn_limit: 'max_turn_requests',
  length: 'max_tokens',
  refusal: 'refusal',
};

export function failureResult(
  classification: ProviderFailureClass,
  evidence: string,
  message: string,
): ResultChunk {
  return { type: 'result', isError: true, failure: { class: classification, evidence }, errors: [message] };
}

export function terminalResult(run: RunExport, resume: string | undefined, text: string | undefined): ResultChunk {
  const sessionId = run.session_id ?? undefined;
  if (resume !== undefined && sessionId !== resume) {
    // v3.2.5 exports usage_error for several resume failures with no specific code.
    // Leaving sessionNotFound unset also prevents Archon from retrying with a fresh session.
    return failureResult('misconfigured', `vibe.${run.outcome}`, 'Vibe could not confirm the requested session. Check that it is available in the configured VIBE_HOME.');
  }

  let result: ResultChunk = { type: 'result' };
  const code = run.error?.code;
  if (run.outcome !== 'finished') {
    const knownCode = code && Object.hasOwn(errorClasses, code) ? code as keyof typeof errorClasses : undefined;
    const classification = knownCode ? errorClasses[knownCode]
      : run.outcome === 'price_limit' ? 'budget_exceeded'
      : run.outcome === 'config_error' || run.outcome === 'usage_error' ? 'misconfigured'
      : 'unknown';
    result = failureResult(
      classification,
      knownCode ? `vibe.${run.outcome}:${knownCode}` : `vibe.${run.outcome}`,
      `Vibe ended with outcome ${run.outcome}.`,
    );
  } else if (sessionId === undefined) {
    throw new Error('Vibe run export did not confirm a session ID.');
  }

  return {
    ...result,
    text,
    sessionId,
    resumed: resume === undefined ? undefined : true,
    stopReason: stopReasons[run.outcome],
    cost: run.cost_usd ?? undefined,
    ...(run.usage ? { tokens: {
      input: run.usage.input_tokens, output: run.usage.output_tokens,
      total: run.usage.total_tokens, cacheRead: run.usage.cached_input_tokens,
    } } : sessionId ? { tokensUnknown: true } : {}),
  };
}
