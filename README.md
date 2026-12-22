# Mistral Vibe provider for Archon

Run Archon host workflow nodes with Mistral Vibe using `provider: vibe`.
The plugin streams completed replies and tool results, reports per-run usage
and cost when Vibe supplies them, and resumes Vibe's saved sessions.

## Prerequisites

- Archon **0.20.2** on Apple Silicon macOS or Linux x64
- A stable Mistral Vibe **3.2** release at **3.2.5 or later**, installed on the
  Archon host. For example, run `uv tool install 'mistral-vibe>=3.2.5,<3.3.0'`.
- A working native Vibe setup on that host. Use Vibe's own login or configure
  the API credentials required by your Vibe model provider.

The Archon process must find `vibe` on its `PATH`. Set `VIBE_BIN_PATH` to an
absolute executable path to use a specific installation. Archon can install
the plugin before Vibe is available. Run `archon doctor` to check CLI availability.

The existing v0.1.0 binary release requires Vibe 3.2.5. The patch range above
applies to builds from this source.

```sh
archon plugin add clovnrian/archon-provider-vibe@v0.1.0
```

## Workflow

Save [the example](examples/vibe-review.yaml) under `.archon/workflows/`.
It uses Vibe's configured default model. To choose another model, add
`model: your-vibe-alias` beside `provider: vibe`.

```yaml
name: vibe-review
description: Review a checkout and summarize the findings.
provider: vibe
nodes:
  - id: review
    prompt: Review the current checkout for correctness issues. Do not edit files.
  - id: summarize
    depends_on: [review]
    context: shared
    prompt: Summarize the three most important findings from your review.
```

The second node reopens the first node's exact Vibe session and keeps its
saved model. Keep the same `VIBE_HOME` across turns. Archon supplies the checkout
and node environment. Vibe applies its own workspace trust and approval settings.
In programmatic mode Vibe denies calls that still require interactive approval.

v0.1.0 supports host workflows and scalar `context: shared`. Container execution,
session forks, structured output, model discovery, and Archon-native chat tools
are outside this release's scope.

[Verification, release, and community listing guide](docs/verify-and-publish.md)

## Development

Use Bun 1.4.5 and Python 3 for the CLI fixture.

```sh
bun --no-env-file install --frozen-lockfile
bun run check
bun run build --outfile dist/archon-provider-vibe
TEST_PROVIDER_BINARY=dist/archon-provider-vibe bun run test
VIBE_BIN_PATH=/absolute/path/to/vibe bun --no-env-file tests/smoke.ts dist/archon-provider-vibe
```

The smoke test uses Archon 0.20.2 on `PATH`, separate Archon and Vibe homes, and
a loopback test model. CI produces platform binaries, `checksums.txt`, and the
vendored license in the `release-assets` artifact. Pushing a new `v*` tag
publishes those files to GitHub Releases after both platform builds pass.

[Archon provider contract](https://github.com/coleam00/Archon/tree/v0.20.2/packages/provider-contract) ·
[Vibe programmatic mode](https://github.com/mistralai/mistral-vibe/blob/v3.2.5/docs/programmatic-mode.md)
