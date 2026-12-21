import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import {
  executionContextSchema,
  providerChunkSchema,
  systemPromptInputSchema,
  type ProviderChunk,
  type SendQueryOptions,
} from '@archon/provider-contract';
import { PROVIDER_PLUGIN_MAX_MESSAGE_BYTES } from '@archon/provider-contract/plugin/wire';
import { z } from 'zod';
import { VibeProvider } from './provider';
import { readEntries, selfCommand } from './vibe-cli';

export const SUPERVISOR_MODE = '--vibe-supervisor';

const querySchema = z.object({
  prompt: z.string(),
  cwd: z.string(),
  resumeSessionId: z.string().optional(),
  options: z.object({
    model: z.string().optional(),
    systemPrompt: systemPromptInputSchema.optional(),
    appendSystemPrompt: z.string().optional(),
    execContext: executionContextSchema.optional(),
  }),
});
const errorFrame = z.object({ error: z.string() });

/**
 * Archon can kill the plugin group as soon as it stops consuming. This detached
 * supervisor owns the Vibe run and watches a dedicated pipe for plugin death.
 */
export class SupervisedVibeProvider extends VibeProvider {
  override async *sendQuery(
    prompt: string,
    cwd: string,
    resumeSessionId?: string,
    options: SendQueryOptions = {},
  ): AsyncGenerator<ProviderChunk> {
    const signal = options.abortSignal;
    if (signal?.aborted) return;
    const [executable, ...args] = selfCommand(SUPERVISOR_MODE);
    const child = spawn(executable, args, {
      detached: true, stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, ...options.env },
    });
    const closed = new Promise<number | null>(resolve => {
      child.once('error', () => resolve(null));
      child.once('close', resolve);
    });
    child.stdin.on('error', () => { /* A closed supervisor is observed on stdout. */ });
    const stop = () => { child.stdin.end(); };
    signal?.addEventListener('abort', stop, { once: true });

    let settled = false;
    try {
      if (signal?.aborted) return;
      const { model, systemPrompt, appendSystemPrompt, execContext } = options;
      child.stdin.write(JSON.stringify({
        prompt, cwd, resumeSessionId, options: { model, systemPrompt, appendSystemPrompt, execContext },
      }) + '\n');

      for await (const frame of readEntries(child.stdout, PROVIDER_PLUGIN_MAX_MESSAGE_BYTES)) {
        if (signal?.aborted) return;
        const failure = errorFrame.safeParse(frame);
        if (failure.success) throw new Error(failure.data.error);
        const chunk = providerChunkSchema.parse(frame);
        if (chunk.type === 'settled') settled = true;
        else yield chunk;
      }
      if (!signal?.aborted && (await closed !== 0 || !settled)) {
        throw new Error('The Vibe run supervisor closed before settlement.');
      }
    } finally {
      stop();
      await closed;
      signal?.removeEventListener('abort', stop);
    }
    if (!signal?.aborted) yield { type: 'settled' };
  }
}

function writeFrame(frame: ProviderChunk | { error: string }): Promise<void> {
  return new Promise((resolve, reject) => {
    process.stdout.write(JSON.stringify(frame) + '\n', error => error ? reject(error) : resolve());
  });
}

export async function superviseVibe(): Promise<void> {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const lifetime = new AbortController();
  const stop = () => lifetime.abort();
  input.on('close', stop);
  process.stdout.on('error', stop);
  try {
    const request = await new Promise<string | undefined>(resolve => {
      input.once('line', resolve);
      input.once('close', () => resolve(undefined));
    });
    if (request === undefined || lifetime.signal.aborted) return;
    const { prompt, cwd, resumeSessionId, options } = querySchema.parse(JSON.parse(request));
    for await (const chunk of new VibeProvider().sendQuery(prompt, cwd, resumeSessionId, {
      ...options, abortSignal: lifetime.signal,
    })) {
      if (lifetime.signal.aborted) break;
      await writeFrame(chunk);
    }
  } catch (error) {
    if (!lifetime.signal.aborted) {
      const message = error instanceof Error ? error.message : 'The Vibe run supervisor failed.';
      await writeFrame({ error: message }).catch(stop);
    }
  } finally {
    input.close();
    process.stdin.destroy();
  }
}
