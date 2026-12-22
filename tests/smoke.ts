import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import manifest from '../archon-plugin.json';
import { descriptor } from '../src/provider';

const binary = process.argv[2];
const vibe = process.env.VIBE_BIN_PATH ?? Bun.which('vibe');
assert(binary && vibe && isAbsolute(vibe), 'Pass a compiled provider and set an absolute VIBE_BIN_PATH.');
const root = await realpath(await mkdtemp(join(tmpdir(), 'archon-vibe-smoke-')));
const cwd = join(root, 'checkout');
const vibeHome = join(root, 'vibe');
const plugins = join(root, 'archon', 'plugins');
const env = {
  HOME: root,
  USER: process.env.USER,
  PATH: process.env.PATH,
  TMPDIR: root,
  VIBE_HOME: vibeHome,
  ARCHON_HOME: join(root, 'archon'),
  ARCHON_TELEMETRY_DISABLED: '1',
  VIBE_BIN_PATH: vibe,
  LOCAL_TEST_API_KEY: 'loopback-test-only',
  GIT_CONFIG_NOSYSTEM: '1',
};

const requestSchema = z.object({
  model: z.string(),
  messages: z.array(z.object({ role: z.string(), content: z.unknown().optional() })),
  tools: z.array(z.object({ function: z.object({ name: z.string() }) })).optional(),
});
const turns = ['VIBE_SMOKE_FIRST', 'VIBE_SMOKE_SECOND'];
const workdirs: string[] = [];
const requests: z.infer<typeof requestSchema>[] = [];
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    if (new URL(request.url).pathname !== '/v1/chat/completions') return new Response(null, { status: 404 });

    const payload = requestSchema.parse(await request.json());
    const last = payload.messages.at(-1);
    const user = [...payload.messages].reverse().find(message => message.role === 'user');
    const turn = turns.findIndex(marker => JSON.stringify(user?.content)?.includes(marker));
    if (turn < 0) return new Response('Unexpected smoke-test prompt', { status: 400 });
    requests.push(payload);

    let delta, reason;
    if (last?.role === 'tool') {
      workdirs.push(JSON.stringify(last.content));
      delta = { role: 'assistant', content: `Smoke turn ${turn + 1} completed` };
      reason = 'stop';
    } else {
      const tool = payload.tools?.find(({ function: fn }) => /(?:^|[._])bash$/.test(fn.name));
      if (!tool) return new Response('Vibe did not offer bash', { status: 400 });
      delta = { role: 'assistant', tool_calls: [{
        index: 0, id: `call_smoke_${turn}`, type: 'function',
        function: { name: tool.function.name, arguments: JSON.stringify({ command: 'pwd' }) },
      }] };
      reason = 'tool_calls';
    }

    const record = {
      id: `chatcmpl-smoke-${requests.length}`, object: 'chat.completion.chunk',
      created: 1, model: payload.model,
    };
    const events = [
      { ...record, choices: [{ index: 0, delta, finish_reason: null }] },
      { ...record, choices: [{ index: 0, delta: {}, finish_reason: reason }] },
      { ...record, choices: [], usage: { prompt_tokens: 40, completion_tokens: 6, total_tokens: 46 } },
    ];
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
  },
});

async function unsealDirectories(directory: string): Promise<void> {
  // Archon seals the workflow source snapshot read-only.
  await chmod(directory, 0o700);
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) await unsealDirectories(join(directory, entry.name));
  }
}

async function command(...argv: string[]): Promise<string> {
  const child = Bun.spawn(argv, { cwd, env, stdout: 'pipe', stderr: 'pipe', signal: AbortSignal.timeout(90_000) });
  const [out, err, exit] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  assert.equal(exit, 0, `${argv.slice(0, 3).join(' ')} failed\n${out}\n${err}`);
  return out;
}

try {
  await mkdir(join(cwd, '.archon', 'workflows'), { recursive: true });
  await mkdir(vibeHome, { recursive: true });
  const origin = `http://127.0.0.1:${server.port}`;
  await writeFile(join(vibeHome, 'config.toml'), `
active_model = "fallback"
enable_telemetry = false
enable_update_checks = false
enable_connectors = false
vibe_base_url = "${origin}"

[[providers]]
name = "local-test"
api_base = "${origin}/v1"
api_key_env_var = "LOCAL_TEST_API_KEY"
api_style = "openai"
backend = "generic"

[[models]]
name = "test-model"
provider = "local-test"
alias = "vibe-smoke"
input_price = 0.1
output_price = 0.2

[[models]]
name = "unexpected-model"
provider = "local-test"
alias = "fallback"
input_price = 0.1
output_price = 0.2
`);
  await writeFile(join(cwd, '.archon', 'workflows', 'vibe-smoke.yaml'), `
name: vibe-smoke
description: Test the Vibe provider and exact session reuse with a loopback model.
provider: vibe
model: vibe-smoke
nodes:
  - id: first
    prompt: "VIBE_SMOKE_FIRST. Run pwd and report the current checkout."
    idle_timeout: 30000
  - id: second
    model: fallback
    context: shared
    depends_on: [first]
    prompt: "VIBE_SMOKE_SECOND. Run pwd again and report the current checkout."
    idle_timeout: 30000
`);
  assert.match(await command('archon', '--version'), /Archon CLI v0\.20\.2\b/);
  const vibeVersion = (await command(vibe, '--version')).trim();
  assert.match(vibeVersion, /^vibe \d+\.\d+\.\d+/);
  console.log(`Testing ${vibeVersion}.`);
  await command('git', 'init', '-b', 'main');
  await command('git', 'add', '.');
  await command('git', '-c', 'user.name=Smoke test', '-c', 'user.email=smoke@example.invalid', 'commit', '-m', 'Smoke fixture');

  // Use the installer receipt layout so the real Archon loader discovers the compiled executable.
  const id = 'local/archon-provider-vibe';
  const receipts = join(plugins, 'installed', id);
  const executable = join(plugins, manifest.executable);
  await mkdir(receipts, { recursive: true });
  await copyFile(resolve(binary), executable);
  await chmod(executable, 0o755);
  const sha256 = createHash('sha256').update(await readFile(executable)).digest('hex');
  await writeFile(join(receipts, 'receipt.json'), JSON.stringify({
    schemaVersion: 1, id, manifest, descriptor, tag: `v${descriptor.version}`,
    commit: '0'.repeat(40), installedAt: new Date().toISOString(),
    files: [{ path: manifest.executable, sha256 }],
  }));
  await command('archon', 'project', 'add', '--path', cwd, '--name', 'vibe-smoke');
  const output = await command(
    'archon', 'workflow', 'run', '--workflow', 'vibe-smoke', '--project', 'vibe-smoke', '--no-worktree',
  );
  assert.match(output, /completed/i);
  assert.equal(requests.length, 4);
  assert(requests.every(request => request.model === 'test-model'));
  assert.equal(workdirs.length, 2);
  assert(workdirs.every(workdir => workdir.includes(cwd)), 'Both Vibe tool calls must run in Archon’s checkout');
  assert(requests[2]?.messages.some(message =>
    message.role === 'assistant' && JSON.stringify(message.content)?.includes('Smoke turn 1 completed'),
  ), 'The second node must receive the first node’s conversation history');
  const journals = await readdir(join(vibeHome, 'logs', 'session', 'unified'), { withFileTypes: true });
  assert.equal(journals.filter(entry => entry.isDirectory()).length, 1, 'Expected one native Vibe session');
  console.log('Archon completed both nodes in one Vibe session. Both pwd calls ran in the checkout.');
} finally {
  await server.stop(true);
  await unsealDirectories(root);
  await rm(root, { force: true, recursive: true });
}
