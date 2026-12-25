# Azure DevOps Pipelines

This folder contains Azure DevOps pipelines for the TypeAgent repo.

## Pipeline inventory

### Consolidated build & publish

| Pipeline                      | Purpose                                                                                                                                                                                                                        |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `azure-build-publish-all.yml` | **Primary pipeline.** Builds all TypeAgent artifacts in a single run and publishes them under a unified version to the Azure Artifacts Universal feed and Azure Blob Storage. Replaces the individual publish pipelines below. |

### Independent pipelines

| Pipeline                            | Purpose                                                                                                                  |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `azure-smoke-tests.yml`             | Required PR and merge-queue check. CLI and shell tests only; broad live integration runs independently.                  |
| `azure-live-tests.yml`              | Independent Linux live integration after relevant main changes, daily, and manually on main. Not a required merge check. |
| `azure-build-docker-container.yml`  | Builds and pushes the TypeAgent Docker image to ACR (builds inside ACR).                                                 |
| `azure-docs-aggregation-signal.yml` | Documentation signal pipeline.                                                                                           |
| `component-detection.yml`           | Security / compliance component detection scan.                                                                          |

### Shared templates

| Template                             | Purpose                                                  |
| ------------------------------------ | -------------------------------------------------------- |
| `include-prepare-repo.yml`           | Checkout + npm registry auth + Node setup + pnpm install |
| `include-install-pnpm.yml`           | corepack enable + pnpm store configuration               |
| `include-update-package-version.yml` | Stamp prerelease version across all workspace packages   |

## Pipeline variables (configure in ADO UI)

The consolidated pipeline requires these variables to be set on the pipeline
definition (or in a linked variable group):

| Variable                    | Description                                                              |
| --------------------------- | ------------------------------------------------------------------------ |
| `INSTALL_REGISTRY`          | npm registry URL for `pnpm install` (internal Azure Artifacts feed)      |
| `PUBLISH_REGISTRY`          | npm registry URL for `npm publish` (may be same feed, different view)    |
| `azureSubscription`         | Azure Resource Manager service connection (Workload Identity Federation) |
| `azureStorageAccountName`   | Azure Blob Storage account for shell/MSI uploads                         |
| `azureStorageContainerName` | Container name within the storage account                                |
| `SigningAgentPool`          | Managed pool authorized for the Windows shell and MSI signing jobs       |
| `SigningWindowsImage`       | Windows image alias with the Windows SDK, SignTool and WiX support       |

Set both signing variables in Azure DevOps with queue-time overrides disabled.
Authorize the publishing pipeline individually on the pool. The pool must be
able to reach the signing vault. The certificate tasks use the Azure CLI
service connection, not the agent's identity. Verify both signing jobs on an
actual publishing run before restricting the vault's network access.

### Smoke and live test agents

Set these nonsecret variables under **Edit → Variables** on each Azure DevOps
pipeline. Leave queue-time overrides disabled. Keep the actual pool name and
image aliases in Azure DevOps, not in the repository.

| Variable           | Pipelines      | Value                                                 |
| ------------------ | -------------- | ----------------------------------------------------- |
| `TestAgentPool`    | Smoke and live | Name of the managed pool authorized for the test jobs |
| `TestLinuxImage`   | Smoke and live | Ubuntu 24.04 image alias compatible with Playwright   |
| `TestWindowsImage` | Smoke only     | Windows image alias for the full shell suite          |

Authorize each pipeline individually under **Agent pools → Security → Pipeline
permissions**. The smoke change detector stays on Microsoft-hosted Ubuntu.
Azure CLI tasks use their service connection's login rather than an identity
provided by the agent. The standalone CLI smoke step uses workload identity.
After changing aliases, verify the actual agent OS and key provisioning on
both smoke legs and the live job. A YAML preview alone does not validate routing.

## Smoke tests on pull requests from forks

Keep **TypeAgent Smoke Tests** required for PRs and merge-queue candidates.
For changes that require smoke coverage, the CLI and shell tests must pass
on the candidate being merged. A run on an older revision or a post-merge
`main` run does not validate that candidate.

Under **Edit pipeline → ⋮ → Triggers → Pull request validation**:

- **Build pull requests from forks of this repository:** On.
- **Make secrets available to builds of forks:** Off.
- **Require a team member's comment before building a pull request:** Only for
  pull requests from non-team members. `/azp run` approves starting the run;
  it does not grant the fork access to protected resources.

Restrict the private feed and Azure service connection in Azure DevOps, not
in PR-editable YAML. The [smoke job](./azure-smoke-tests.yml) authenticates
to the feed and reads Key Vault configuration. If an isolated pre-merge run
cannot execute the required tests without giving fork code those credentials,
leave the PR blocked. Do not enable fork secrets or skip the tests to get a
green check.

## Smoke browser setup

Required ADO smoke installs only Chromium, matching the shell's Playwright
projects and Electron tests. Windows uses `playwright install chromium` without
`--with-deps`: Playwright's Windows dependency installer enables Media Foundation
on Server images, which these tests do not exercise. Linux retains
`playwright install --with-deps chromium` for its native browser prerequisites.
The full Windows shell suite, Linux smoke selection and CLI checks are unchanged.
Broad live integration and the manually dispatched GitHub smoke workflow retain
their existing browser prerequisites.

Validate on a fresh hosted agent before relying on the savings. Compare browser
installation, dependency installation, build, test and complete job durations
separately, and verify the full test inventory still passes. Browser setup savings
are not evidence of an equivalent reduction in total gate time.

## Independent live integration

`azure-live-tests.yml` runs broad provider-backed tests outside the required
`TypeAgent Smoke Tests` check. The moved live-test task retains
`continueOnError: true`, matching its previous advisory behavior in smoke.
Failures remain visible as issues in the independent run and can be investigated
separately. Dependency setup, build, key provisioning and cleanup remain blocking;
required CLI and shell coverage is unchanged.

Register it as **TypeAgent Live Tests**, separate from required PR and
merge-queue checks.

The live pipeline:

- Batches relevant pushes to `main` and runs daily at 09:43 UTC even when the
  source has not changed.
- Has no PR or merge-queue trigger and checks the source branch before starting
  the job. Do not configure UI trigger overrides that enable fork/PR builds.
- Skips non-main branches unless an authorized operator explicitly queues a
  manual branch run with `validateCandidate: true`. This permits validation
  before merging the new YAML; PR refs and automatic branch runs remain excluded.
- Reuses `include-prepare-repo.yml`, Node 24, Ubuntu 24.04, and the previous
  libsecret/Playwright prerequisites. It builds before running the same Linux
  `test:live` selection previously in smoke.
- Provisions keys in a separate blocking `AzureCLI@2` task before the advisory
  live-test task takes its own fresh federated login. The live task retains a
  60-minute limit; the complete job has a 90-minute limit. Only the live-test
  task has `continueOnError`; this does not suppress job cancellation or
  infrastructure failures.
- Removes generated `.env` and `config.local.yaml` on success, failure, or
  cancellation, with a five-minute cancellation cleanup budget.

### One-time registration and ordered rollout

Adding YAML does not create an Azure Pipelines definition. When provisioning
another project or restoring this configuration, validate the replacement
before deploying the smoke cutover:

1. Publish the new live entry point separately, keeping the old smoke live step.
   To validate before merge, register from the reviewed candidate branch without
   an initial run; queue that exact commit manually with `validateCandidate: true`.
   Do not interpret a skipped job or a YAML preview as successful execution.
2. Register a separate GitHub-backed pipeline named **TypeAgent Live Tests** with
   YAML path `pipelines/azure-live-tests.yml`, using the existing TypeAgent
   GitHub service connection. Use the candidate branch only during validation;
   switch the default to `refs/heads/main` after the new YAML lands there.
3. Configure `REGISTRY` and `azureSubscription` using the existing smoke
   pipeline's approved feed and federated service connection. Authorize only
   this pipeline for those resources; do not broaden access to all pipelines.
4. Choose a failure-notification owner/subscription and verify a main-branch run,
   including authentication, native dependencies, failure reporting, and cleanup.
   Existing live-test failures remain advisory; verify they are visible and
   track their investigation separately from setup or infrastructure failures.
5. After main activation and verified execution and cleanup, deploy the removal from
   required smoke. Preserve that pipeline's name,
   required check, PR/fork approval settings, and merge-queue triggers. Do not
   add **TypeAgent Live Tests** as a required PR/merge-queue check.

Roll back by restoring the old smoke live step and disabling the separate
pipeline's automatic triggers to avoid duplicate live executions. Separate
pipelines can still contend for organization-level agent capacity; monitor that
queue while validating the latency improvement.

Offline contract checks, from `ts/`:

```powershell
pnpm run ci:node --test tools\scripts\test\liveTestsPipeline.spec.mjs tools\scripts\test\smokeTestsAuthorization.spec.mjs
```

These checks do not authenticate, fetch keys, call models, or validate Azure
service-connection permissions. Azure-side validation and a real pipeline run
remain rollout requirements.

## GitHub sharded build/test CI

Sharded CI is the default for PRs, main pushes, merge queues and manual runs. It
exercises all supported OS/Node targets without Azure access or model keys.
Its test selections match normal gating: full Linux/Windows coverage and the
existing minimal macOS compatibility suites, not full macOS package tests.
The daily schedule uses sharded full macOS package coverage on Node 24/26. Local test
defaults are unchanged. Documentation-only PRs keep their fast path; changes
to TypeScript or the sharded workflows/action require complete validation.

Scheduled full macOS runs and explicit manual macOS qualifications have a
180-minute workspace-test budget shared by the first pass and any retries, inside
a 240-minute job limit. The workspace budget does not apply to ordinary PRs,
other manual rollbacks, or local runs unless explicitly
set through `TYPEAGENT_TEST_WORKSPACE_TIMEOUT_MS` (positive integer milliseconds).
On expiry the harness reports the deadline and owned process PID, terminates
that process tree and preserves captured assertion failures as blocking.
Root-script coverage remains independently required. A deadline is an infrastructure failure,
not a recovered flaky test. Cancellation also cleans up the owned process tree.
These limits do not replace fixing test resource leaks or failed assertions.

From GitHub Actions, manually run **build-ts** with its default inputs, or use:

```powershell
gh workflow run build-ts.yml --repo microsoft/TypeAgent --ref <candidate-branch>
```

For an isolated full macOS qualification on a feature branch, use:

```powershell
gh workflow run build-ts.yml --repo microsoft/TypeAgent --ref <candidate-branch> -f macos_qualification=true
```

This opt-in selects the same full macOS Node 24/26 test coverage as the nightly
schedule. Each runtime builds the workspace once and
executes four complete-package lanes plus independent root-script/memory-quality
tests. Each lane contains exactly one of dispatcher, default agent provider,
memory service, or memory MCP server, plus a duration-balanced share of the
other packages. Packages run sequentially inside each lane; the original
`test:local` scripts, lifecycle hooks, chained checks and retry budget remain.
This is whole-package sharding, not the normal 13-suite compatibility selection.
The collector requires every planned package/script and all four lanes on both
runtimes; missing, failed or mismatched reports block qualification.

Each full macOS lane retains the approved 180-minute workspace and 240-minute
outer limits. The legacy matrix, duplicate unsharded memory controls and their
`fanout_experiment` / `fanout_include_controls` dispatch inputs have been removed.
Ordinary Ubuntu/Windows coverage and minimal macOS PR compatibility coverage
are unchanged. Optional cache/artifact settings remain available and off by
default; promotion of macOS sharding does not promote those settings.
Verify the resulting run's `headSha` against the published
candidate commit. GitHub cron schedules execute from the default branch; this
manual branch dispatch queues a one-off qualification without changing cron.

The stable aggregate check is **TypeScript CI**. It requires successful coverage
selection and the complete selected sharded graph; failed, cancelled, skipped
or missing required work is blocking. Only a successful explicit
documentation-only path decision permits a no-op check. PR formatting and all
four ratchets run once in sharded analysis.

### Required-check migration and rollback

The six `build_ts (OS, Node)` jobs are temporary result-forwarding aliases, not
test executors or a legacy rollback. Their `node_label` values preserve the
required check names, including `26.14.0`; only `ci-fanout.yml` selects the
test runtimes. The aliases remain until the active main ruleset has moved to
**TypeScript CI**. Deploy the workflow before changing protection:

1. Merge through the existing six required checks. Verify the new aggregate on
   ordinary main, PR and merge-group execution; update stale candidates as needed.
   No additional manual qualification campaign is required for this rollout.
2. Read the current effective rules and owning ruleset immediately before
   cutover. The reviewed repository ruleset is `18685584`; do not assume it
   remains the only source of policy:

   ```powershell
   gh api repos/microsoft/TypeAgent/rules/branches/main
   gh api repos/microsoft/TypeAgent/rulesets/18685584
   ```

3. In one ruleset update replace only the six Node 24/26 `build_ts` contexts with
   `TypeScript CI`, retaining GitHub Actions integration ID `15368`. Preserve
   `Repo Policy Check`, both .NET checks, `TypeAgent Smoke Tests` and its integration,
   strictness, conditions, merge queue, reviews and every unrelated rule.
   Read back both effective rules and the ruleset to verify the exact change.
4. Only after that cutover remove the compatibility alias job in a follow-up.
   Do not combine deletion of still-required checks with an undeployed policy.

Before cutover, rollback is a source revert while the six aliases remain
required. After cutover, coordinate restoration of the previous contexts with
the matching workflow; never remove protection or leave a required aggregate
without an implementation. The retired manual legacy selector is not a rollback
mechanism.

Generated-file and managed-runtime root fixtures report subprocess failures with
the fixture stage, argument boundaries, working directory, PID, elapsed time,
exit status, signal, and spawn error. Captured stdout and stderr are labeled even
when empty, credential values are redacted, and long fields retain their head
and tail with an explicit truncation marker. These diagnostics do not retry failed
commands or convert infrastructure failures into assertion successes. Diagnose
fixture setup failures independently from product assertions and qualification
collector failures.

### Paired setup and smoke measurements

GitHub fan-out does not inject setup/artifact profiling, emit nested
`TYPEAGENT_CI_PROFILE` observations, or add fluid-build timing flags. Use native
GitHub job/step timestamps and cache-action logs to compare setup, build,
artifact transfers, tests, scheduling gaps, and post-job work without adding
instrumentation to those operations. Artifact integrity checks and native
runtime probes remain mandatory. Azure smoke profiling remains unchanged.

Compare two branch refs pointing to the **same commit**, with otherwise identical
inputs. Separate refs prevent the manual workflow concurrency policy from
cancelling one arm:

```powershell
gh workflow run build-ts.yml --repo microsoft/TypeAgent --ref <control-ref> -f fanout_native_cache=false
gh workflow run build-ts.yml --repo microsoft/TypeAgent --ref <candidate-ref> -f fanout_native_cache=true
gh run view <run-id> --repo microsoft/TypeAgent --json jobs
gh run view <run-id> --repo microsoft/TypeAgent --log > <local-run-log>
```

Keep the independent memory producer, complete OS/Node matrix, full workspace
builds, test inventories, build-cache policy, compression, and artifact format
unchanged. Native-cache restore state does not establish whether the ordinary
package-store cache was cold. Use ordinary step timings from the duration report
for transfers, combined setup, and post-job cache work. Job durations and
parallel stage timings overlap; their sum is not a dependency-graph critical
path. The existing native cache remains off by default.

Azure Smoke Tests accepts `smokeBuildScope=full` (unchanged production coverage)
or the opt-in `smoke-closure` candidate. The latter builds `agent-cli`,
`agent-shell`, and their transitive build dependencies using fluid-build; it does
not remove CLI/shell tests, browser setup, fresh AzureCLI login, secret cleanup,
or external fork-approval controls. Both variants print task timings and a
`smoke-build` stage observation. The shared pnpm bootstrap installs the exact
`packageManager` version with standalone npm/pnpm and the authenticated project
npmrc; it does not enable Corepack or change the disabled Azure store-cache policy.
Store/concurrency settings are project-scoped so fresh hosted agents do not need
a user-global pnpm bin directory or shell-profile changes.

Queue both smoke variants at the same exact source SHA. Retrieve their build
metadata and Azure task timelines using existing authorized tooling, then run:

```powershell
node tools/scripts/ciProfile.mjs report --azure-build <build-json> --azure-timeline <timeline-json>
```

The report keeps skipped/incomplete durations null, failed tasks and attempts
visible, and wall time separate from parallel task totals. Compare checkout,
dependency/browser setup, build, authentication, CLI, shell, and teardown costs
independently. Report Azure required-check latency separately from GitHub wall
time/runner-minutes. One matched pair is qualification, not a p50/p95 speedup
claim. Broad live integration is independent and is not part of this dispatch.

The reusable `ci-fanout.yml` calls `ci-fanout-target.yml` independently
for each combination of Ubuntu, Windows and macOS with Node
24.22.1 and 26.15.1 for ordinary coverage; scheduled/full macOS coverage selects
only macOS on those runtimes. Node 22 remains supported by package engines and
installers, but CI qualification intentionally covers Node 24 and 26 only.
Declared support is not a claim of Node 22 CI qualification. Each ordinary
target includes the client's compiled view protocol
dynamically imported by memory-service tests. It fingerprints and uploads that
small runtime closure and then finishes. It does not build the remaining
workspace or run non-memory tests, and does not depend on those jobs.
Unrelated application bundles are not uploaded to memory-only consumers.

Memory timeline and source-following fixtures poll background work until it
settles, with a 60-second deadline below Jest's 90-second test timeout. They
return immediately on completion and report the last state on timeout; failed
or cancelled ingestion still fails the test. This accommodates slow hosted
filesystem work without fixed sleeps, retries or reduced coverage.

Within each target, an independent `workspace_build` job builds the workspace once
and publishes a fingerprinted compiled-output artifact and partition plan.
`remainder`, `package_partitions` and `roots` jobs consume matching outputs without rebuilding;
they never gate the memory consumers. The full workspace payload intentionally
trades transfer/storage for avoiding repeated builds: the validated local payload
was 614 MiB across 15,128 files. Its new hosted transfer and verification costs
must be measured, not assumed free or equivalent to the small memory artifact.

Linux/Windows remainder jobs exclude memory service, dispatcher and default agent
provider. Dispatcher/provider files run in four duration-balanced groups per
OS/Node, only on Linux/Windows. macOS remainder jobs retain exactly the eight
non-memory compatibility suites; no full dispatcher/provider partitions run there.
The 77 remaining Linux/Windows packages use four deterministic, duration-balanced
whole-package lanes per target, with the original package concurrency of three
inside each lane. The canonical macOS compatibility selection uses one lane.
Remainder jobs use the existing retry harness. Root script and memory-quality
tests run independently of package tests on every target; their subphase timings
are reported separately while retaining the original short-circuit failure policy.
Linux UI tests follow the root phases, reusing that consumer's setup and artifact.
Chained/non-Jest package phases
remain intact. Platform-independent formatting and lint run once in a separate
blocking analysis job.

Every workspace package using `node --test` or `tsx --test` must retain both
the spec reporter and `tools/scripts/nodeTestFailureReporter.mjs`, with both
destinations set to stdout. The shared reporter writes structured failures
when the workspace harness supplies `TYPEAGENT_TEST_FAILURES_DIR`; without
those artifacts, a failed package remains blocking but cannot be retried.
Node and chained test commands use whole-package retries, preserving compiler
steps and lifecycle hooks. Recovered failures remain visible as flaky; failures
remaining after the existing two retries remain blocking.

Jest packages must load the shared Jest configuration so failures reach the same
retry harness. The workflow CLI uses this configuration as well; killed or
timed-out CLI children are infrastructure failures with signal and captured
output, never successful exit-zero results. Its 30-second child deadline and
dry-run policy assertions are unchanged.

Offline memory build/consolidation fixtures use a shared elapsed-time waiter.
Its 30-second default bounds individual reads as well as polling and reports
the last observed state; recovery stages share a 45-second budget inside the
unchanged 60-second test deadline. Recovery cases copy a closed, materialized
baseline and disable unrelated discovery, but still execute actual consolidation,
interrupted-effect replay and restart/idempotency checks. These remain offline
correctness gates, not provider-backed live tests; no retry budget was added.

The Windows native-hook pipe fixture records startup phases around helper
compilation and pipe creation. Readiness failures include those phases, elapsed
time, PID, exit/signal status, launch errors, and bounded stdout/stderr tails
(4,096 characters each). These diagnostics do not change its 15-second
readiness deadline or OS pipe/child identity assertions.

CI orchestration uses `pnpm run ci:node tools/scripts/<script>.mjs ...`.
This supplies pnpm's JavaScript CLI through `npm_execpath`, letting nested
workspace discovery and partition tests invoke Node directly without a command
shell on any platform. Bare `node` or `pnpm exec node` does not supply that
package-script context and is not supported for these orchestration commands.
The dependency-free qualification job sets
`pnpm_config_verify_deps_before_run=false` so pnpm 11 does not implicitly install
the entire workspace before reading reports. Producers and test consumers retain
their normal dependency installation and verification.

The `full-without-memory` test profile differs from `full` by exactly one pnpm
filter excluding `@typeagent/memory-service`; it is used only by qualification
legacy memory-only remainders. The new `fanout-remainder` profile additionally
excludes exactly `agent-dispatcher` and `default-agent-provider`, which must pass
their separate partitions. On macOS, `macos-compat-without-memory` reuses the
existing compatibility list minus its five memory-service suites. Those five
suites are selected explicitly for both memory discovery and shard
execution; the full memory-service inventory is used only on Linux/Windows.
The remainder and memory selections together equal the existing 13-suite macOS
compatibility selection. Missing compiled compatibility suites fail explicitly.
Local selections are unchanged. Scheduled runs and explicit manual macOS
qualifications use full package lanes; ordinary CI keeps minimal macOS coverage.

Each producer uploads compiled `dist` outputs and a manifest containing the exact source SHA, lockfile hash,
OS/architecture, Node/ABI, output hashes, and the complete selected Jest spec inventory.
Only manifest-listed files are staged into a new runner-temp directory before
upload, avoiding recursive artifact globs through workspace dependencies.
Dependencies and credential files are not uploaded.

Fresh test runners install their own native dependencies, restore only matching
outputs, verify the manifest, and run memory-service Jest specs without rebuilding.
Four file-level shards consume the same per-OS/Node artifact. All six toolchain
combinations must report, giving 24 memory-test reports. Artifact and result
names include Node versions to prevent collisions. Actual organization/OS
runner capacity can still queue jobs. Duplicate unsharded controls and the
obsolete Node-selection alias have been retired. Collectors require exactly
the planned four shards on Node 24 and 26 and reject extra control or Node 22
reports.
Each memory group waits only for its matching target's memory producer.
Likewise, workspace consumers wait only for their matching workspace producer:
there are no cross-OS/Node producer barriers. A failed target blocks final
qualification without skipping successful targets' independent measurements.
Ordinary full-scope validation has 86 executable jobs during migration, including
the stable aggregate and six compatibility aliases; removing the aliases after
the ruleset cutover reduces that to 80. Runner capacity and repeated native installations
must be measured rather than assuming unlimited parallelism.

Runner-local dependency installation retries visibly up to three times, with
bounded backoff and forced reimport/rebuild after a failed attempt. Frozen
lockfiles, strict peers and the repository's native install-script policy remain
in force. Exhaustion fails the job; installation failures are not suppressed.

Dispatcher/provider groups use a deterministic longest-processing-time-first
plan seeded from hosted per-file Linux/Windows timings. Missing timing entries
are explicitly reported and weighted by the observed package median, not treated
as measured zero-cost tests. Plans cover each discovered eligible file exactly
once, preserve the provider's existing ignored suite, and fail if package script
or lifecycle assumptions change. Consumers check the restored inventory against
fresh discovery. Failed files get up to two serial, fresh-process, no-cache
retries; all attempt JSON and new per-file timings are uploaded. Retry-only
successes remain visible. Qualification requires all 32 package reports in
addition to the 24 memory reports, 18 exact remainder reports and successful
analysis, build, root and Linux UI jobs. Remainder reports preserve full script
inventories, selected packages, artifact fingerprints and producer provenance.

Refresh the seed from hosted logs or downloaded `.partition.json` reports:

```powershell
pnpm run ci:node tools\scripts\ciPackagePartitions.mjs profile <source-run-id> <windows-log> <linux-log>
pnpm run ci:node tools\scripts\ciWorkspaceLanes.mjs profile <source-run-id> <first-pass-windows-log> <first-pass-linux-log>
```

Local Windows/Node 24 execution discovered 147 dispatcher and 61 provider files.
All four combined groups passed on their first attempt: 6,277 assertions passed
and 371 were reported pending/skipped under the existing test conditions.
Combined package execution took 92.0-112.4 seconds per group, excluding build,
consumer setup, artifact verification and discovery. These local measurements
are not hosted CI wall-clock evidence. Both checked-in profiles now use hosted
run 42129894103: all 208 dispatcher/provider files and all 77 remaining packages.
First-pass and retry timings must be profiled separately.

### Optional build and artifact experiments

The manual fan-out dispatch also accepts:

- `fanout_build_cache=true` (default false): coherent `dist` outputs and
  incremental metadata keyed to the exact source SHA, lockfile, package manager,
  OS/architecture, Node/ABI and hosted runner image version. Compiler, generator
  and .NET inputs are pinned by the source/lockfile and stock runner-image keys.
  There are no cross-commit prefix restores. A hit is integrity-checked before
  restoration, and the normal full build still runs. Missing/corrupt caches fail
  explicitly. Native dependencies, broker binaries outside `dist`, credentials
  and fluid-build completion receipts are not cached. This conservative prototype
  helps same-commit reruns, not the first cold build of a new commit.
- `fanout_native_cache=true` (default false): runtime/image-specific pnpm
  side-effect reuse, with real Node and Electron SQLite write/read probes.
  Exactly one producer saves each key. Failed installation or runtime probes
  trigger visible bounded uncached reimport; exhaustion fails the job. Hosted
  trials eliminated Windows/Linux source rebuilds but have not established a
  successful net workflow speedup, so this is not enabled by default.
- `fanout_compact_artifact=true` (default false): separate dispatcher/provider
  and whole-package remainder payloads derived from each consumer's complete
  transitive workspace dependency inventory, including test and optional
  dependencies and built-in agents. The node-provider test agent loaded by
  relative path is included explicitly. Generated assets and source maps remain;
  dispatcher/provider payloads omit incremental metadata, while remainder lanes
  retain it because whole-package tests can invoke the compiler.
  Root and UI consumers retain the full artifact until their smaller closures
  are independently qualified. Consumer scope, exact inventory, script selection,
  SHA/OS/Node/ABI/lockfile and hashes remain blocking checks.
  Workspace discovery compares canonical filesystem paths so temp-directory
  aliases and Windows junctions do not invalidate those containment checks.
- `fanout_artifact_compression=0|3|6` (default 6): controlled compression A/B
  measurements. Compare producer upload plus consumer extraction/verification,
  not archive bytes alone.

These options remain opt-in for manual experiments; default sharded CI leaves
build caching, native side-effect reuse and compact artifacts disabled.
More consumers can increase total transfer volume even when individual payloads
shrink. Neither caching nor compact artifacts are promoted without hosted
matrix qualification and measured critical-path/cost results.

Local Windows/Node 24 candidate validation passed all 208 dispatcher/provider
specs and all 77 remaining packages from clean scoped restores. The compact
dispatcher/provider payload is 155.15 MiB versus 614.19 MiB for the full local
workspace; the 150 MiB investigation target remains unmet. Remainder dependency
closures vary substantially and are not all comparably small. Coherent cache
restoration followed by the normal full build passed, including native broker
publication. The complete root phases passed (511 unit tests, five existing
skips, then 282 memory-quality tests). These are functional local results,
not hosted cold-build, Linux/macOS/UI or end-to-end latency qualification.

The final qualification rejects missing, failed, cancelled or skipped analysis,
producer or consumer work,
mixed artifacts, missing/duplicate test files, missing per-file assertions and
failed assertion outcomes. Assertion names must be nonempty and statuses valid;
existing pending/todo assertions are reported separately, not counted as passes.
Memory shards intentionally do not retry. Existing retries are preserved for the remaining packages;
memory failures remain blocking rather than being hidden by automatic reruns.
Its summary reports test-process timings only;
use job/step timings separately for build, dependency setup, artifact transfer,
queue delay, and runner cost. One run is functional qualification, not proof of
a 30-minute full merge gate or a statistically established speedup.

### Measured duration and next targets

The successful Node 24/26 shard-only baseline completed in 18m09s
([run 42272195529](https://github.com/microsoft/TypeAgent/actions/runs/42272195529)).
An opt-in native-cache cold-population run passed in 20m34s; the populated-key
17m55s follow-up failed memory tests and is not a qualified speedup.
These historical six-target experiments do not qualify the current production
graph or the separately required Azure/.NET checks.
The first nine-target [PR run 42297124484](https://github.com/microsoft/TypeAgent/actions/runs/42297124484)
took 23m52s and failed two Node 22 memory cases and two Windows installer
fixtures. Qualification and all nine compatibility checks correctly failed.
The repaired [nine-target run 42303655771](https://github.com/microsoft/TypeAgent/actions/runs/42303655771)
passed in 21m01s with independently qualified 36 memory, 48 partition and 27 lane
reports. Its [20m29s repeat](https://github.com/microsoft/TypeAgent/actions/runs/42307785264)
failed on remaining restart-head and paused-draft fixture races. These are not
repeated successful latency samples.

Consolidation fixtures now wait for runnable queued maintenance as well as
running work before and after reading inventories, preserving deferred, failed,
paused and manual work semantics. Paused draft edits refresh their inventory
and cloned content on bounded optimistic-head conflicts; other errors and
exhaustion propagate. Deterministic regressions preserve restart-head assertions,
original content and maintenance-release behavior. The final candidate requires
its own complete hosted qualification.

That diagnostic run's critical Windows/Node 22 workspace producer spent 183s in
setup, 544s building and 62s in post-setup cache work. The final remainder
consumer spent another 171s in setup and 317s in its test step. The memory
MCP-server package accounted for 228.396s of first-pass process time in that
lane. Profile its file-level distribution before further partitioning; adding
whole-package lanes cannot subdivide that package.

The immediate target is approximately twenty-minute TypeScript validation, with
fifteen minutes as the next iteration. Prioritize producer compilation, repeated
consumer setup and root/remainder tails before adding more runner nodes: more
test shards do not shorten those serial stages. Historical cold builds alone
took 2.27-7.72 minutes. Same-commit cache hits cannot establish new-commit
cold-build performance, and additional runners can increase total CI cost.

A ten-minute gate needs a measured budget such as at most one minute of
queue/setup, three minutes building, five minutes in the slowest parallel test
lane (including consumer setup/transfer), and one minute aggregating/finishing.
That requires faster or safely cached builds, measured runtime-closure transfer,
enough runner concurrency, further remainder/root-test optimization as measured,
and keeping comparison controls out of normal gating after qualification.
All-required-check latency also depends on completing the separately gated
Azure live-test cutover; shortening this workflow alone does not establish a
ten-minute complete CI gate.

No tests are moved out of required validation by this rollout.

### Measuring complete CI duration

From `ts/`, collect read-only timing evidence for explicit comparable run IDs:

```powershell
node tools\scripts\ciDurationReport.mjs --repo microsoft/TypeAgent --run <baseline-run-id> --run <candidate-run-id> > ci-duration-report.json
```

The command requires authenticated `gh` access. It reads active default-branch
required-check rules, paginates GitHub jobs/checks/statuses, and includes every
attempt of each selected workflow run. Reports distinguish latest-attempt wall
time, elapsed time since the first attempt, summed GitHub runner execution, and
the observed span until all required checks finish. Azure-backed GitHub checks
contribute to the required-check span, but not GitHub runner cost.

Missing, queued or running required checks leave the all-required duration
unknown, not green. Failed and cancelled runs remain in the output and outcome
counts; successful-duration distributions are explicitly labeled. p50 uses the
median and p95 uses nearest rank. Individual job/step timings remain available
for attribution. Queue delay and in-process test-retry time are not inferred.

Rules and latest check results are sampled at reporting time, so this is not a
historical reconstruction of branch protection. In particular, main pushes may
lack PR-only required checks; use comparable PR/merge-group runs for gate
comparisons. Verify source/coverage equivalence separately and retain reports
outside source control. A small successful sample is not a p95 performance claim.
