# Verify, release, and list the Vibe provider

This source targets Archon **0.20.2** and stable Mistral Vibe releases from **3.2.5** up to **3.3.0** exclusive on Apple Silicon macOS and Linux x64. The published v0.1.0 release requires Vibe 3.2.5.

## 1. Verify the source

1. Open [GitHub Actions](https://github.com/clovnrian/archon-provider-vibe/actions/workflows/build.yml) and find **Verify and build provider** for the commit you intend to release. Check that the macOS and Linux jobs both pass. Each job type-checks the source, builds a native executable, and runs Archon's conformance suite against the adapter and the compiled executable.
2. To reproduce the checks locally, use Bun 1.4.5 and Python 3. Run these commands from the repository root.

   ```sh
   bun --no-env-file install --frozen-lockfile
   bun run check
   bun run build --outfile dist/archon-provider-vibe
   TEST_PROVIDER_BINARY=dist/archon-provider-vibe bun run test
   ```

3. With Archon 0.20.2 on `PATH` and a supported Vibe patch installed, run the two-node smoke test. Use the absolute path to the Vibe executable if several versions are installed.

   ```sh
   archon --version
   vibe --version
   VIBE_BIN_PATH="$(command -v vibe)" bun --no-env-file tests/smoke.ts dist/archon-provider-vibe
   ```

   The smoke test uses temporary Archon and Vibe homes and a test model on localhost. A passing run prints `Archon completed both nodes in one Vibe session. Both pwd calls ran in the checkout.` It also verifies that the second node kept the first node's model. This check uses no model API credentials.

## 2. Publish the GitHub release

1. In a checkout of the tested commit that contains the release workflow, create and push a new version tag. Substitute the version you are releasing for `v0.1.1`.

   ```sh
   git tag -a v0.1.1 -m "Release v0.1.1"
   git push origin refs/tags/v0.1.1
   ```

2. Open the [Actions run](https://github.com/clovnrian/archon-provider-vibe/actions/workflows/build.yml) for the new tag. After both platform builds and tests pass, CI generates the checksums, uploads the four files to a draft, and publishes it. Confirm the new release appears under [GitHub Releases](https://github.com/clovnrian/archon-provider-vibe/releases) with these assets.

   - `archon-provider-vibe-darwin-arm64`
   - `archon-provider-vibe-linux-x64`
   - `checksums.txt`
   - `archon-provider-contract.LICENSE.txt`

3. If uploading fails, rerun the failed job. It can reuse the draft and publish after all four files upload. Archon reads the manifest from the tag and checks the downloaded executable against `checksums.txt`. [Archon plugin publishing guide](https://archon.diy/guides/publishing-plugins/#build-and-release-an-executable)

## 3. Verify what users install

Use a fresh terminal session with Archon 0.20.2 and a working Vibe login or model configuration for the release you are verifying. Set `VIBE_BIN_PATH` to an absolute path if you need to choose a specific executable. Repeat this check on both supported platforms if available.

1. From a clone of this repository, create an isolated Archon home and install the tagged release. Replace `v0.1.0` with the published tag you want to test.

   ```sh
   export ARCHON_HOME="$(mktemp -d)"
   archon plugin add clovnrian/archon-provider-vibe@v0.1.0
   archon plugin list
   archon doctor
   ```

   Look for the selected tag and a passing Vibe CLI check. The doctor check verifies the executable and version. The next step verifies that Vibe can actually use your configured model.

2. In that clone, run the example workflow. It uses your Vibe configuration and can send model requests.

   ```sh
   mkdir -p .archon/workflows
   cp examples/vibe-review.yaml .archon/workflows/vibe-review.yaml
   archon project add --path "$PWD" --name vibe-verification
   archon workflow run --workflow vibe-review --project vibe-verification --no-worktree
   ```

   Confirm that `review` and `summarize` both complete and the summary refers to the first node's findings. If the run fails, check `archon doctor` for CLI discovery and test the same Vibe model and login directly. If you also use a running Archon server, restart it after installing a provider. [Archon provider installation behavior](https://archon.diy/guides/publishing-plugins/#provider-plugins)

## 4. List it for the Archon community

1. On the [GitHub repository](https://github.com/clovnrian/archon-provider-vibe), open **About** settings and add the repository topic `archon-plugin`.
2. After the next daily refresh, look for `provider-vibe` in the [Archon Plugins index](https://archon.diy/plugins/). The index discovers public repositories by topic and reads their default-branch manifests. Direct installs work once the release is available. [Archon listing and refresh rules](https://archon.diy/guides/publishing-plugins/#listing-and-refresh)
3. If you want to announce the release, share it in [Archon Discussions → Show and Tell](https://github.com/coleam00/Archon/discussions/categories/show-and-tell). Include the tagged install command, the supported versions and platforms, and a link to the [example workflow](../examples/vibe-review.yaml).
