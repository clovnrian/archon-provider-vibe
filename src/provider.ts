import {
  systemPromptText,
  type CredentialStatus,
  type IAgentProvider,
  type ProviderChunk,
  type ProviderDiagnostics,
  type ProviderModelCatalog,
  type ResultChunk,
  type SendQueryOptions,
} from '@archon/provider-contract';
import { PROVIDER_PLUGIN_PROTOCOL, type ProviderPluginDescriptor } from '@archon/provider-contract/plugin';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { version } from '../package.json';
import { inspectVibe, startVibe, VIBE_VERSION_RANGE } from './vibe-cli';
import { failureResult, mapEntry, nativeSessionId, readRunExport, terminalResult } from './vibe-output';

export const descriptor = {
  protocol: PROVIDER_PLUGIN_PROTOCOL,
  id: 'vibe',
  displayName: 'Mistral Vibe',
  version,
  credentials: { kind: 'static', specs: [] },
  configSchema: { type: 'object', additionalProperties: false },
  capabilities: {
    backgroundWork: 'unobserved',
    sessionResume: true,
    envInjection: true,
    tokenReporting: true,
    costReporting: true,
    stopReasonReporting: true,
    turnCountReporting: false,
    resolvedModelReporting: false,
    containerExec: false,
    structuredOutput: false,
    nativeTools: false,
    mcp: false,
    hooks: false,
    skills: false,
    plugins: false,
    agents: false,
    toolRestrictions: false,
    requiresAllPropertiesRequired: false,
    costControl: false,
    effortControl: false,
    fallbackModel: false,
    sandbox: false,
    settingSources: false,
  },
} satisfies ProviderPluginDescriptor;

export class VibeProvider implements IAgentProvider {
  getType(): string {
    return descriptor.id;
  }

  getCapabilities(): ProviderPluginDescriptor['capabilities'] {
    return descriptor.capabilities;
  }

  async listModels(): Promise<ProviderModelCatalog> {
    return { state: 'unsupported' };
  }

  async checkCredential(): Promise<CredentialStatus> {
    return { state: 'not_checked', source: 'native' };
  }

  async diagnose({ signal }: Parameters<NonNullable<IAgentProvider['diagnose']>>[0]): Promise<ProviderDiagnostics> {
    const check = await inspectVibe(process.env, process.cwd(), signal);
    return { checks: [{
      id: 'vibe.cli',
      label: 'Vibe CLI',
      ...('problem' in check
        ? { status: 'fail', message: check.problem, remedy: `Install a supported Vibe release (${VIBE_VERSION_RANGE}) or set VIBE_BIN_PATH.` }
        : { status: 'ok', message: `Vibe ${check.version} is available.` }),
    }] };
  }

  async *sendQuery(
    prompt: string,
    cwd: string,
    resumeSessionId?: string,
    options: SendQueryOptions = {},
  ): AsyncGenerator<ProviderChunk> {
    const signal = options.abortSignal;
    if (signal?.aborted) return;
    const env = { ...process.env, ...options.env };
    let result: ResultChunk | undefined;

    if (options.execContext?.kind === 'container') {
      result = failureResult('misconfigured', 'vibe.host_required', 'Vibe requires host execution.');
    } else if (resumeSessionId !== undefined && !nativeSessionId.safeParse(resumeSessionId).success) {
      result = failureResult('misconfigured', 'vibe.invalid_session', 'Vibe requires a full native session ID.');
    } else {
      const check = await inspectVibe(env, cwd, signal);
      if (signal?.aborted) return;
      if ('problem' in check) {
        result = failureResult('misconfigured', 'vibe.cli_unavailable', check.problem);
      } else {
        const runDir = await mkdtemp(join(tmpdir(), 'archon-vibe-')).catch(() => {
          throw new Error('Could not create a private Vibe run directory.');
        });
        try {
          const promptPath = join(runDir, 'prompt.txt');
          const outputPath = join(runDir, 'export.json');
          const args = ['--prompt-file', promptPath, '--output=streaming', '--output-dir', runDir, '--workdir', cwd];
          const system = options.systemPrompt === undefined
            ? options.appendSystemPrompt : systemPromptText(options.systemPrompt);
          try {
            await writeFile(promptPath, prompt, { mode: 0o600, flag: 'wx' });
            if (system !== undefined) {
              const systemPath = join(runDir, 'system.txt');
              await writeFile(systemPath, system, { mode: 0o600, flag: 'wx' });
              args.push('--system-prompt-file', systemPath);
            }
          } catch {
            throw new Error('Could not prepare Vibe prompt files.');
          }

          if (resumeSessionId !== undefined) args.push(`--resume=${resumeSessionId}`);
          else if (options.model !== undefined) args.push(`--model=${options.model}`);

          if (signal?.aborted) return;
          const runtime = startVibe(check.executable, args, cwd, env, signal);
          try {
            let text: string | undefined;
            const closedTools = new Set<string>();
            for await (const entry of runtime.entries) {
              if (signal?.aborted) return;
              for (const chunk of mapEntry(entry, closedTools)) {
                if (chunk.type === 'agent_message_chunk') text = chunk.text;
                yield chunk;
              }
            }
            if (signal?.aborted) return;
            const run = await readRunExport(outputPath, await runtime.exitCode(), check.version);
            if (run.outcome === 'terminated' || run.outcome === 'aborted') {
              throw new Error('Vibe stopped before completing the turn.');
            }
            result = terminalResult(run, resumeSessionId, text);
          } catch (error) {
            if (!signal?.aborted) throw error;
          } finally {
            await runtime.dispose();
          }
        } finally {
          await rm(runDir, { recursive: true, force: true }).catch(() => {
            throw new Error('Could not remove the private Vibe run directory.');
          });
        }
      }
    }

    if (signal?.aborted || result === undefined) return;
    if (result.sessionId) yield { type: 'session', sessionId: result.sessionId };
    if (signal?.aborted) return;
    yield result;
    if (!signal?.aborted) yield { type: 'settled' };
  }
}
