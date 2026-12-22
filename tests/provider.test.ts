import { afterEach, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import type { ProviderChunk, SendQueryOptions } from '@archon/provider-contract';
import { runProviderConformance } from '@archon/provider-contract/conformance';
import { connectProvider } from '@archon/provider-contract/plugin';
import { VibeProvider, descriptor } from '../src/provider';

const binary = process.env.TEST_PROVIDER_BINARY;
const fixture = resolve(import.meta.dir, 'fake-vibe.py');
const sessionId = '2ebf1576-6b09-4ace-8623-4f41c7b056ee';
const missingId = '6b3b71b3-2b44-4dde-80ee-c315514e6ffc';
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

async function setup(scenario: string) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'archon-vibe-test-')));
  directories.push(cwd);
  const record = join(cwd, 'record.json');
  const inherited = Object.entries(process.env).filter(
    (entry): entry is [string, string] => entry[1] !== undefined,
  );
  const env: Record<string, string> = {
    ...Object.fromEntries(inherited),
    VIBE_BIN_PATH: fixture,
    TEST_VIBE_CASE: scenario,
    TEST_VIBE_RECORD: record,
    INJECTED_VALUE: 'node-env',
  };
  return { cwd, env, record };
}

async function collect(chunks: AsyncIterable<ProviderChunk>): Promise<ProviderChunk[]> {
  const result = [];
  for await (const chunk of chunks) result.push(chunk);
  return result;
}

async function usePlugin<T>(
  env: NodeJS.ProcessEnv,
  run: (client: Awaited<ReturnType<typeof connectProvider>>) => Promise<T>,
  cwd?: string,
): Promise<T> {
  const argv = binary ? [resolve(binary)] : [process.execPath, '--no-env-file', resolve('src/main.ts')];
  const child = Bun.spawn(argv, { cwd, env, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' });
  try {
    const client = await connectProvider({
      readable: child.stdout,
      writable: new WritableStream({
        write(bytes) { child.stdin.write(bytes); child.stdin.flush(); },
        close() { child.stdin.end(); },
      }),
    });
    try {
      return await run(client);
    } finally {
      await client.close();
    }
  } finally {
    child.stdin.end();
    await child.exited;
  }
}

for (const mode of ['adapter', 'process'] as const) {
  describe(mode === 'process' && binary ? 'compiled executable' : mode, () => {
    async function* turn(
      data: Awaited<ReturnType<typeof setup>>,
      options: SendQueryOptions = {},
      resume?: string,
    ): AsyncGenerator<ProviderChunk> {
      const prompt = '--this is data\n$(echo shell)';
      if (mode === 'adapter') {
        yield* new VibeProvider().sendQuery(prompt, data.cwd, resume, { ...options, env: data.env });
        return;
      }
      // Bridge the plugin stream so the tests can observe and cancel a live turn.
      const stream = new TransformStream<ProviderChunk, ProviderChunk>();
      const writer = stream.writable.getWriter();
      const running = usePlugin(data.env, async client => {
        for await (const chunk of client.sendQuery(prompt, data.cwd, resume, options)) {
          await writer.write(chunk);
        }
      }).then(() => writer.close(), error => writer.abort(error));
      try {
        yield* stream.readable;
      } finally {
        await running;
      }
    }

    test('passes the Archon provider conformance suite', async () => {
      async function* run(scenario: string) {
        yield* turn(await setup(scenario));
      }
      expect(await runProviderConformance({
        capabilities: descriptor.capabilities,
        turns: [{ name: 'fresh', run: () => run('success') }],
        toolTurn: { name: 'tool effects', run: () => run('success') },
        failureCases: [{
          name: 'rate limit after reply', run: () => run('failure'),
          expected: 'rate_limited', evidence: 'rate_limit',
        }],
      })).toEqual([]);
    }, 20_000);

    test('streams UTF-8, tool outcomes and per-run usage, and cleans temporary files', async () => {
      const data = await setup('success');
      const chunks = await collect(turn(data, { model: 'local', systemPrompt: ['One', 'Two'] }));
      expect(chunks[0]).toEqual({ type: 'agent_message_chunk', text: 'héllo' });
      expect(chunks.filter(chunk => chunk.type === 'tool_call_update')).toMatchObject([
        { toolCallId: 'done', status: 'completed', output: 'contents' },
        { toolCallId: 'denied', status: 'failed', refused: true, output: 'Denied' },
        { toolCallId: 'interrupted', status: 'cancelled' },
      ]);
      expect(chunks.at(-2)).toMatchObject({
        type: 'result', text: 'héllo', sessionId, cost: 0.0007, stopReason: 'end_turn',
        tokens: { input: 12, output: 3, total: 15, cacheRead: 2 },
      });
      const invocation = JSON.parse(await readFile(data.record, 'utf8'));
      expect(invocation).toMatchObject({
        cwd: data.cwd, model: 'local', system: 'One\n\nTwo', injected: 'node-env',
        prompt: '--this is data\n$(echo shell)',
      });
      expect(existsSync(invocation.dir)).toBe(false);
    });

    test('finds Vibe on PATH when no override is supplied', async () => {
      const data = await setup('success');
      await symlink(fixture, join(data.cwd, 'vibe'));
      const { VIBE_BIN_PATH: _override, ...env } = data.env;
      const chunks = await collect(turn({ ...data, env: { ...env, PATH: `${data.cwd}:${env.PATH}` } }));
      expect(chunks.at(-2)).toMatchObject({ type: 'result', text: 'héllo' });
    });

    test('accepts a later 3.2 patch and reads its export', async () => {
      const data = await setup('success');
      data.env.TEST_VIBE_VERSION = '3.2.7';
      const chunks = await collect(turn(data));
      expect(chunks.at(-2)).toMatchObject({ type: 'result', sessionId, tokens: { input: 12, output: 3 } });
      expect(chunks.at(-1)).toEqual({ type: 'settled' });
    });

    test('rejects incompatible export metadata even for a supported patch', async () => {
      for (const metadata of [{ TEST_VIBE_EXPORT_SCHEMA: '2' }, { TEST_VIBE_EXPORT_VERSION: '3.2.8' }]) {
        const data = await setup('success');
        Object.assign(data.env, metadata, { TEST_VIBE_VERSION: '3.2.7' });
        await expect(collect(turn(data))).rejects.toThrow('Vibe run export does not match');
        expect(existsSync(JSON.parse(await readFile(data.record, 'utf8')).dir)).toBe(false);
      }
    });

    test('resumes the exact native session with its saved model', async () => {
      const data = await setup('success');
      const chunks = await collect(turn(data, { model: 'ignored' }, sessionId));
      expect(chunks.at(-2)).toMatchObject({ type: 'result', sessionId, resumed: true });
      expect(JSON.parse(await readFile(data.record, 'utf8'))).toMatchObject({ resume: sessionId, model: null });
    });

    test('makes missing sessions and unexpected session IDs fail visibly', async () => {
      for (const scenario of ['missing', 'success']) {
        const data = await setup(scenario);
        const chunks = await collect(turn(data, {}, missingId));
        expect(chunks.at(-2)).toMatchObject({ type: 'result', isError: true });
        expect(chunks.at(-2)).not.toHaveProperty('sessionId');
        expect(chunks.at(-2)).not.toHaveProperty('sessionNotFound');
        expect(JSON.stringify(chunks)).not.toContain('PRIVATE');
        expect(JSON.parse(await readFile(data.record, 'utf8')).resume).toBe(missingId);
      }
    });

    test('retains partial streamed output on a classified failure without exposing diagnostics', async () => {
      const data = await setup('failure');
      const chunks = await collect(turn(data));
      expect(chunks[0]).toMatchObject({ type: 'agent_message_chunk', text: 'héllo' });
      expect(chunks.at(-2)).toMatchObject({
        type: 'result', isError: true, failure: { class: 'rate_limited' },
      });
      expect(chunks.at(-1)).toEqual({ type: 'settled' });
      expect(JSON.stringify(chunks)).not.toContain('PRIVATE');
    });

    test('fails without settlement when Vibe exits without a valid export', async () => {
      const data = await setup('broken_export');
      const chunks: ProviderChunk[] = [];
      await expect((async () => {
        for await (const chunk of turn(data)) chunks.push(chunk);
      })()).rejects.toThrow('export');
      expect(chunks.map(chunk => chunk.type)).toEqual(['agent_message_chunk']);
      expect(existsSync(JSON.parse(await readFile(data.record, 'utf8')).dir)).toBe(false);
    });

    test.each(['cancel', 'stubborn'] as const)('cancels a live Vibe process group (%s)', async scenario => {
      const data = await setup(scenario);
      const controller = new AbortController();
      let child: number | undefined;
      try {
        for await (const chunk of turn(data, { abortSignal: controller.signal })) {
          expect(chunk.type).toBe('agent_message_chunk');
          if (chunk.type === 'agent_message_chunk') child = Number(chunk.text);
          controller.abort();
        }
        expect(Number.isInteger(child)).toBe(true);
        const invocation = JSON.parse(await readFile(data.record, 'utf8'));
        expect(existsSync(data.record + '.stopped')).toBe(scenario === 'cancel');
        expect(existsSync(invocation.dir)).toBe(false);
        expect(() => process.kill(invocation.pid, 0)).toThrow();
        // A killed orphan can briefly remain as a zombie, so check that it stopped writing.
        const heartbeat = data.record + '.child';
        const last = await readFile(heartbeat, 'utf8');
        await Bun.sleep(200);
        expect(await readFile(heartbeat, 'utf8')).toBe(last);
      } finally {
        controller.abort();
        if (child) {
          try { process.kill(child, 'SIGKILL'); } catch { /* Already gone. */ }
        }
      }
    }, 15_000);
  });
}

test('handshake, discovery, and credential check work without Vibe', async () => {
  await usePlugin({ ...process.env, VIBE_BIN_PATH: '/no/such/vibe' }, async client => {
    expect(client.descriptor).toEqual(descriptor);
    expect(await client.listModels({
      scope: 'install', env: {}, signal: new AbortController().signal,
    })).toEqual({ state: 'unsupported' });
    expect(await client.checkCredential({ model: 'default', env: {}, signal: AbortSignal.timeout(5_000) })).toEqual({
      state: 'not_checked', source: 'native',
    });
    expect((await client.diagnose({ signal: AbortSignal.timeout(5_000) })).checks[0]).toMatchObject({ id: 'vibe.cli', status: 'fail' });
  });
});

test.each(['2.9.5', '3.2.4', '3.2.7-rc.1', '3.3.0'])('rejects unsupported Vibe %s', async version => {
  await usePlugin({ ...process.env, VIBE_BIN_PATH: fixture, TEST_VIBE_VERSION: version }, async client => {
    const { checks } = await client.diagnose({ signal: AbortSignal.timeout(5_000) });
    expect(checks[0]).toMatchObject({ status: 'fail' });
    expect(checks[0].message).toContain('3.2.5');
  });
});

test('doctor reports the installed supported patch', async () => {
  await usePlugin({ ...process.env, VIBE_BIN_PATH: fixture, TEST_VIBE_VERSION: '3.2.7' }, async client => {
    const { checks } = await client.diagnose({ signal: AbortSignal.timeout(5_000) });
    expect(checks[0]).toMatchObject({ status: 'ok', message: 'Vibe 3.2.7 is available.' });
  });
});

test.skipIf(!binary)('compiled provider does not autoload local dotenv or bunfig', async () => {
  const { cwd, env } = await setup('success');
  await writeFile(join(cwd, '.env'), 'VIBE_BIN_PATH=/not/the/test/vibe\n');
  await writeFile(join(cwd, 'bunfig.toml'), 'preload = ["./tripwire.ts"]\n');
  await writeFile(join(cwd, 'tripwire.ts'), 'throw new Error("local bunfig loaded");\n');
  const { VIBE_BIN_PATH: _override, ...ambient } = env;
  await symlink(fixture, join(cwd, 'vibe'));
  await usePlugin({ ...ambient, PATH: `${cwd}:${ambient.PATH}` }, async client => {
    const { checks } = await client.diagnose({ signal: AbortSignal.timeout(5_000) });
    expect(checks[0]).toMatchObject({ status: 'ok' });
  }, cwd);
});

test('cleans up Vibe when Archon kills the plugin group after dropping the consumer', async () => {
  const data = await setup('cancel');
  const argv = binary ? [resolve(binary)] : [process.execPath, '--no-env-file', resolve('src/main.ts')];
  const plugin = spawn(argv[0], argv.slice(1), {
    env: data.env, detached: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const pid = plugin.pid!;
  const exited = once(plugin, 'exit');
  let childPid: number | undefined;
  try {
    const client = await connectProvider({
      readable: Readable.toWeb(plugin.stdout),
      writable: Writable.toWeb(plugin.stdin),
    });
    const chunks = client.sendQuery('cancel after one chunk', data.cwd);
    const first = await chunks.next();
    assertAssistantChunk(first.value);
    childPid = Number(first.value.text);
    await chunks.return(undefined);
    process.kill(-pid, 'SIGKILL');
    await exited;
    const invocation = JSON.parse(await readFile(data.record, 'utf8'));
    for (let attempt = 0; attempt < 100 && existsSync(invocation.dir); attempt++) {
      await Bun.sleep(25);
    }
    expect(existsSync(data.record + '.stopped')).toBe(true);
    expect(existsSync(invocation.dir)).toBe(false);
    const heartbeat = data.record + '.child';
    const last = await readFile(heartbeat, 'utf8');
    await Bun.sleep(200);
    expect(await readFile(heartbeat, 'utf8')).toBe(last);
  } finally {
    if (plugin.exitCode === null && plugin.signalCode === null) {
      plugin.kill('SIGKILL');
      await exited;
    }
    if (childPid) {
      try { process.kill(childPid, 'SIGKILL'); } catch { /* Already gone. */ }
    }
    // A failing regression run should not leave the original fixture leader behind.
    if (existsSync(data.record)) {
      const invocation = JSON.parse(await readFile(data.record, 'utf8'));
      if (existsSync(invocation.dir)) {
        try { process.kill(invocation.pid, 'SIGKILL'); } catch { /* Already gone. */ }
        await rm(invocation.dir, { recursive: true, force: true });
      }
    }
  }
}, 15_000);

function assertAssistantChunk(
  chunk: ProviderChunk | void,
): asserts chunk is Extract<ProviderChunk, { type: 'agent_message_chunk' }> {
  if (!chunk || chunk.type !== 'agent_message_chunk') throw new Error('Expected the live Vibe fixture reply.');
}
