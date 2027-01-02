![.github — default community health files for uinaf repositories.](https://uinaf.dev/og/banner/github-defaults.png)

# uinaf/.github

Shared CI and default [contributing](CONTRIBUTING.md) and [security](SECURITY.md)
guidance for uinaf. Repository-local files take precedence.
This guide covers `main`. Read the tagged commit for a specific pin.

- **Check a change:** [scan](#scan), [changed paths](#changed-paths), [reuse passing jobs](#skip-jobs-that-already-passed), [Renovate](#renovate).
- **Publish:** [CLI archives](#publish-cli-archives), [npm](#release-an-npm-package), [npm groups](#release-a-group-of-npm-packages), [Homebrew formulas](#update-a-cli-formula) or [casks](#update-an-app-cask).
- **Control a release:** [manual runs](#release-from-a-manual-run), [approvals](#wait-for-approval-before-a-release), [workflow recovery](#recover-a-workflow-release).
- **Sign or inspect:** [macOS apps](#sign-a-macos-app), [binaries](#sign-a-macos-binary), [CLI releases](#inspect-a-published-cli-release), [container tags](#check-container-tags).

## Pinning

A push to `main` with a releasable Conventional Commit tags a release. Pin
every workflow and action here to that release's commit, with the tag as the
comment, and let the [Renovate preset](#renovate) move the pins:

```yaml
uses: uinaf/.github/.github/actions/scan@<sha> # vX.Y.Z
```

- Zizmor fails a comment that names a branch, such as `# main`.
- Removing an input, adding a required input, renaming an output, or changing
  a default that alters caller behavior ships as a major (`feat!:` or a
  `BREAKING CHANGE` footer). Majors need a human merge in each caller.
- If publication stops, [recover the original run](#recover-a-workflow-release).
  Re-run failed jobs only. A full rerun on a tagged commit stops at planning.

### Wax setup

Release planning, CLI and npm publication, and Homebrew updates use
[Wax](https://github.com/uinaf/wax) at the version pinned in
[scripts/wax.ts](scripts/wax.ts). Each Linux job
verifies the bundled archive and build provenance, then checks the signed
release with GitHub before putting Wax on `PATH`. Callers need no setup step.
Keep the live check in mind when diagnosing a GitHub outage.

## Check container tags

Call [inspect-ghcr](.github/workflows/inspect-ghcr.yml) after pushing an image
and before pinning its digest. Grant `contents: read` and `packages: read`.
The calling repository needs read access to the package. Pass its single-level
`package` name, the build’s `digest` and the expected `tags`, one per line.
The caller must include a build-specific tag. For images, set `platform` to
`linux/arm64` or `linux/amd64`. The check reads GitHub package metadata and
the image configuration by digest. It resolves each tag again through the
registry before returning. It does not run the image or verify deployment.

For a non-runnable OCI artifact, omit `platform` and pass `artifact-type`
with the exact `application/…` media type. Each tag must resolve to one OCI
image manifest with explicit `mediaType` and `artifactType`, an empty OCI config
and at least one layer. The check hashes the raw manifest at each tag.
Verify the layers separately by digest.

Make the pin job depend on inspection and deploy by digest. On `conflict` or
`reconcile`, compare the original build with the current tags. On `unresolved`,
check package visibility and access. Repeating inspection is safe.

## Publish CLI archives

### Configured tracks

**Grants.** Declare `stable` in the project's root `wax.json`. The shared
workflow owner reviews the repository ID, caller workflow, operation and
signer in [the publication grants](release/authority.json). Pin that file's
SHA-256 in [plan-track](.github/workflows/plan-track.yml),
[publish-track](.github/workflows/publish-track.yml),
[publish-npm](.github/workflows/publish-npm.yml),
[audit-formula](.github/workflows/audit-formula.yml),
[update-formula](.github/workflows/update-formula.yml) and
[update-cask](.github/workflows/update-cask.yml).

**Plan and publish.** Call `plan-track.yml` on a push to `main`
with `contents: read`. Skip builds when its `version` output is empty.
When `version` is present, pass `notes-id` and `binding` from that job to
`publish-track.yml` in a job named `publish`. Pass `artifact-id` for the
tested archives and checksum manifest. Source-only releases omit it.
Preparation checks the original files and passes a separate plan digest
to the writer and read-only inspector. Keep both workflows pinned to the
same revision. Restore the original artifacts for recovery.

For projects outside the bundled grants, the owner reviews `release/authority.json`
in its `.github` repository on `main`. Pass the planner’s `policy` to each
publisher. Each job reads the grants again and checks their digest.

**Archives with npm.** Test `package.tgz` with
`release/package.ts` before publication. Attest it and the native files in
a separate caller job. After `publish` returns `complete`, call `publish-npm.yml`
in `release` with the planner’s `policy` as `track-policy`, its `notes-id`,
`version`, `previous` and `notes-digest`, the publisher’s `inspected-binding`
as `binding`, and the tested artifact’s
`package-id` and SHA-512 `digest`. This skips npm tag creation and GitHub
finalization. Retry failed jobs in the original run to reuse those bytes.

**Homebrew.** Pass `policy`, `notes-id`, the same inspected `binding` and `version` to
`update-formula.yml` after the same `publish` job. For an app, call
[`update-cask.yml`](#update-an-app-cask). External owners set
`HOMEBREW_CLIENT_ID` in the caller's `release` environment for an App with
Contents write, installed only on their `homebrew-tap`. Organizations use
federation. GitHub doesn't offer it to personal accounts, so they store
`HOMEBREW_APP_PRIVATE_KEY` in that environment and map it under `secrets`.
The tap's `verify.yml` must test pushes to `homebrew-candidate/**` before promotion.

If an interrupted write left a protected tag or a partial draft, follow
[Wax’s recovery procedure](https://github.com/uinaf/wax#move-past-an-interrupted-configured-release)
before reserving the version in the owner grant. The planner checks public
history. Only the protected writer checks private uploads.

**Build.** Keep `origin/main`, full history and all tags available. Wax plans
CLI and npm releases from that history and the latest immutable release.
Serialize release runs in `.github/workflows/release.yml` unless
[waiting for approval](#wait-for-approval-before-a-release).
Build and test without write access. Attest the tested archives in a separate job
in the caller workflow. Enable immutable releases and protect version tags.
Keep fewer than 4,999 visible releases so the draft fits in 50 pages.
Wax also checks the read budget for the archive count before creating a tag.

Pass the `artifact-id` from `actions/upload-artifact` in this run. Put the
tested `.tar.gz` or `.zip` archives and `SHA256SUMS` or `checksums.txt` at the artifact
root. Grant `contents: write`, `actions: read` and `attestations: read`.
The publisher verifies its own binary before checking the caller’s archives.
It never checks out the caller. Run the [independent inspection](#inspect-a-published-cli-release) only when
`needs.publish.outputs.state == 'complete'`. If the final read of `main` sees
a newer commit, the publisher returns `superseded`. Publication waits for the
next eligible push. A push after that read can still leave the tag on the verified commit.

**Recovery.** Rerun failed jobs with the original artifact. After a possible write, the
publisher can confirm a complete release. A reserved tag or partial draft
requires inspection. Never delete a draft, move a tag or rebuild to retry.
Even a setup failure in the writer makes retries read-only. If no tag or draft
exists, the next eligible push can release the pending changes.

1. Stop further writes. Recover the [original plan files](#recover-a-workflow-release)
   and archives by artifact ID. For older flat artifacts, follow the pinned
   revision’s `prepare` instructions with the original input order.
   Compare the tag target with the run commit.
2. Check each archive's build attestation against the caller workflow, commit
   and `refs/heads/main`. For a draft, check its ID against `Draft creation response ID` in the publisher log,
   its marker against the run ID and plan digest, and every upload against the plan.
3. Stop if the creation response is missing, any write is ambiguous or any
   evidence differs. Keep the run URL, artifact IDs and publisher log. A retry
   cannot finish a partial draft.

**Maintainers:** Keep other writers stopped. Confirm from the original run
which writes never started. A missing asset in a single API response cannot
establish this. If only the tag exists, investigate before doing anything else.
Never create a second draft to recover a lost response.

For a matching draft, use its numeric ID. Add only original files whose uploads
never started. Read back the tag target, draft ID, marker and every asset's
name, state and SHA-256 digest. Stop if any check fails or a request loses its
reply. Once the complete set matches, publish that draft with the tag as its
title and the exact `notes.md` as its body. Re-run failed jobs to check the
immutable release before updating Homebrew.

### Release from a manual run

To release the run's own commit by hand:

```sh
gh workflow run release.yml --ref main
```

Conventional Commits still determine the version. Manual runs support GitHub
releases, signed apps, npm with `track-policy`, Homebrew formulas and casks.
Npm-only tracks still need a push.

1. Set `"onDemand": true` on the track in `wax.json`. See
   [Wax's rules](https://github.com/uinaf/wax/blob/main/docs/reference.md#start-a-release-by-hand).
2. Add `workflow_dispatch` to the workflow's triggers. If people also start
   this workflow by hand for other reasons, limit the plan job to pushes until
   the grants change.
3. Pass the planner's `policy` to every publisher, also in `uinaf`.
4. In the owner grants, set `"event": "workflow_dispatch"` on all grants of
   the track in one change. Pushes cannot release after that. Do this while
   no release runs: a changed grant stops a running release.
5. If the tap App uses workload federation, its policy must also accept
   `workflow_dispatch` events for this caller. Otherwise the tap update
   fails after the release is public.

```yaml
on:
  workflow_dispatch:

jobs:
  plan:
    permissions:
      contents: read
    uses: uinaf/.github/.github/workflows/plan-track.yml@<sha>
```

A run on another branch or on a tag fails, and so does a run with a missing
`policy`. A run with nothing to release succeeds and says so in a notice. If
npm or Homebrew failed after the release became public, re-run the failed jobs
of that run. A new run finds nothing to release.

Serialize the whole workflow, so that a second run is planned after the first
one. Leave out the [approval job](#wait-for-approval-before-a-release): it runs
on pushes only, and here the person who starts the run approves it.

## Update a CLI formula

The [primary](https://github.com/uinaf/homebrew-wax-canary),
[secondary](https://github.com/uinaf/homebrew-wax-canary-secondary) and
[cross-owner](https://github.com/altaywtf/homebrew-wax-canary) taps dispatch
`formula.yml` on main through [review-formula.yml](.github/workflows/review-formula.yml).
Wax selects the destination before checkout. Each tap must reject the other
checkout before it can sign its own `wax-review` branch with its repository
token. These dispatches never request an App token.

Recall, git-ship and wax-canary call [update-formula.yml](.github/workflows/update-formula.yml)
from `release.yml` after successful inspection on a push to `main`.
Set the stable track's `destination` to `tap` in `wax.json`.
Pass `version` without `v`, `notes-id` and `binding`
from the original track planner. Upgrade the planner and formula call together.
Version-only callers must stay on their previous pin. Isolated dispatch
passes empty planner inputs through `review-formula.yml`.
Both preparation and staging restore
the binding and verify the pinned grant. Grant `contents: read` and
`attestations: read`. Release callers also grant `id-token: write`.
Isolated reviews call the read-only [formula audit](.github/workflows/audit-formula.yml).

For `uinaf` formula and cask writers, use GitHub App workload federation. Set
`UINAF_HOMEBREW_CLIENT_ID` in the caller's `release` environment. Restrict
each policy to the calling repository, its release workflow file, pushes
to `main` (or [manual runs](#release-from-a-manual-run) on `main`) and the exact `release` environment node ID. For `job_workflow_ref`,
choose **Matches** and use only the writer that caller needs:

- Formula: `uinaf/.github/.github/workflows/update-formula.yml@*`
- Cask: `uinaf/.github/.github/workflows/update-cask.yml@*`

The policy accepts any ref of that file. Keep each caller pinned to a
reviewed full commit SHA. Review changes to that SHA in the caller's PR;
routine upgrades need no App policy edit.

Each token requests Contents write for one repository. Recall, git-ship and
Slopwake use `uinaf/homebrew-tap`. Only `uinaf/wax-canary` writes
`Formula/wax-canary.rb` in `uinaf/homebrew-wax-canary` through the App.

After staging, the writer signs a candidate and waits for the tap's push
verification (`verify.yml` on `homebrew-candidate/**`) on that commit,
using the caller token to read CI. If `main` moves, rerun failed jobs to stage
against the new base. Promotion only fast-forwards `main`.

Keep dependencies, installation and tests in the
[tap formulas](https://github.com/uinaf/homebrew-tap/tree/main/Formula).
Both the audit and the post-publication installation run `brew test`.
They check the caller and formula path against the
[production grants](release/authority.json) or the
[isolated review destinations](release/formula-reviews.json).
Wax updates only archive URLs and SHA-256 digests.

If the signed push loses its reply, re-run failed jobs. Wax checks the tap
history before staging a change. If the formula changed since audit, compare
the signed commit and the original proposal before proceeding. Never force
a push. A newer release or formula ends the update.

## Update an app cask

Call [update-cask.yml](.github/workflows/update-cask.yml) after inspection with
the signed ZIP's `artifact-id`, plus the same inputs, App and key setup as a
formula. New callers outside `uinaf` need no changes here. They need a `cask`
grant for `Casks/<repository>.rb` and one signed ZIP on the stable track.
Grant `actions: read`, `contents: read`, `attestations: read` and `id-token: write`.

After the update, the workflow installs the app from the tap. It runs the
caller's `smoke` script with the app's path and the version, then uninstalls it.
`smoke` defaults to `scripts/smoke-installed-app.sh`. Set `zapped` to a path
under `HOME` that the uninstall must remove.

## Recover a workflow release

This repository [publishes](.github/workflows/release.yml) only source and notes.
The publisher takes the notes artifact ID and plan binding. Inspection checks
the signed commit and compares the release body with the original `WORKFLOW_NOTES`
file. Wax must independently confirm the same plan.

For a configured release, retain the original `binding.json`, `notes.md`
and `verified.json` by artifact ID, along with `authority.json`. Compare their digests with the original
job outputs and use the policy and binary from the same workflow revision.
Never regenerate the binding or replace a missing plan to resume a draft.

For older `uinaf/.github` runs, download `notes.md` by the original planner's artifact ID.
There are no archives. In a clean directory with those notes, run
`wax prepare-workflow uinaf/.github TAG SHA` with the original publisher
version, tag and run commit to recreate `verified.json`.

- If the writer failed before reserving a tag and no draft exists, the next
  eligible push can publish. A retry of the failed writer can only read.
- If a tag exists without an immutable release, stop and escalate to a maintainer.
  Compare the tag with the run commit and any draft with the original run ID,
  plan digest and draft creation response ID. Missing evidence requires investigation.
  Never move the tag, replace the draft or create a second release.
- If publication finished, choose **Re-run failed jobs**. After a full rerun
  blocks inspection, check the release from this repository with the Node
  version in [mise.toml](mise.toml) and an authenticated GitHub CLI. Use the
  original notes, tag and commit:

```sh
GITHUB_REPOSITORY=uinaf/.github GITHUB_SHA=82afc821f81e1d022a4e71f7eefe702917242687 \
  TAG=v4.13.1 WORKFLOW_NOTES=notes.md node scripts/inspect-release.ts
```

## Sign a macOS App

Call [sign-app](.github/workflows/sign-app.yml) from a protected push to `main` or a manual run on `main`.
The caller uploads only `unsigned.zip` and supplies its artifact ID, ZIP SHA-256,
stable version, expected Apple `team`, protected `environment` (default
`release`) and JSON `profile`. For example:

```json
{
  "app": "Dotfiles",
  "executable": "dotfiles",
  "identifier": "dev.uinaf.dotfiles",
  "architectures": ["arm64"],
  "resources": ["Resources/AppIcon.icns"],
  "archive": "dotfiles-{version}-macos-arm64.zip"
}
```

When upgrading from the original Slopwake workflow, change the pin and
caller together. Keep `artifact-id` and `version`, add `team`, `profile` and
`sha256`, and keep the named `secrets` mapping. GitHub requires that mapping
at each workflow call, including for environment secrets. Map the Developer ID
certificate and password, plus exactly one raw or base64 notary key. Map
the key ID and issuer ID as secrets if they are not environment variables.

List each architecture once, in either order. List every resource relative
to `Contents`. For a ZIP with an outer folder
and companion files, add `"folder":{"name":"Download","files":["NOTICE"]}`.
Nested code and entitlements are unsupported. Keep the profile, team and
environment fixed in the reviewed caller workflow. Protect that workflow and
restrict its environment to authorized pushes on `main`. Anyone who controls
those credentials can sign for the team. The shared workflow grants no access
to other repositories' credentials. Never use `secrets: inherit` or execute
caller code in the signing job.

## Release Slopwake

`uinaf/slopwake` calls [sign-app](.github/workflows/sign-app.yml) on a
push to `main` from `release.yml`. Build `unsigned.zip` with
`ditto -c -k --keepParent slopwake.app unsigned.zip`. Check the
[bundle layout](sign-app/Bundle.swift) when changing app resources.

Use the [cask permissions](#update-an-app-cask) and
[formula writer federation setup](#update-a-cli-formula). Set `zapped` to
`Library/Preferences/dev.uinaf.slopwake.plist`.

Pass the signed artifact ID through installation, attestation and publication.
After inspection, call [update-cask](.github/workflows/update-cask.yml) with
that ID, the planned version and the original planner's `notes-id` and
`binding`. Preparation checks the signed bytes against the release.
Wax verifies the pinned cask grant during preparation, staging and
signed readback. If the tap advances during audit, inspect
the current cask before retrying. Never repeat publication to repair the tap.

## Inspect a published CLI release

Call [inspect-release.yml](.github/workflows/inspect-release.yml) after publication
from the same `main` run. Grant `contents: read` and `attestations: read`.
Pass the stable `tag`, the SHA-256 file name as `checksums`, and the expected
`archives` (one filename per line) from your build matrix. Keep attestation
in the caller's `release.yml`. The check expects an immutable GitHub release
with a lightweight tag and `sha256sum` output for every archive.

After verification, [Wax](https://github.com/uinaf/wax) independently
checks the release from the expected filenames and source. Set `require-bloodletter: true`
to stop downstream jobs if the comparison fails. The default is a warning. The comparison
supports the archive and checksum names [accepted by the publisher](#publish-cli-archives). The workflow
checks the [pinned archive](scripts/wax.ts) and its provenance before use.

To inspect a past release locally with the Node version in [mise.toml](mise.toml)
and an authenticated GitHub CLI:

```sh
GITHUB_REPOSITORY=uinaf/recall GITHUB_SHA=a54eba31ccb35f6d009a358e5aa279612e0f7bff \
  TAG=v0.7.4 CHECKSUMS=SHA256SUMS ARCHIVES='recall-0.7.4-linux-arm64.tar.gz
recall-0.7.4-linux-x64.tar.gz
recall-0.7.4-macos-arm64.tar.gz' node scripts/inspect-release.ts
```

Only `complete` exits successfully. Investigate `conflict` against the expected
commit and filenames. For `unverified`, inspect the GitHub CLI error. Check
for missing attestations or a different signer, ref or commit before retrying.
GitHub CLI also returns exit code 1 for some network failures. For `unresolved`,
check access, timeouts and response format. No result authorizes a write.

## Scan

Add [`actions/scan`](.github/actions/scan/action.yml) as the last step of the
caller's `verify` job, after a checkout. Public repositories rely on GitHub
secret scanning unless they pass `gitleaks: true`.

The scan checks each pull request against its base and covers each pushed
range only if no newer run cancels it. Group the caller's `verify` runs like
this:

```yaml
concurrency:
  group: ${{ github.workflow }}-${{ github.event_name == 'pull_request' && github.ref || github.run_id }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}
```

Release, publish, and deploy jobs in that workflow each take a job-level
`release-${{ github.repository }}-main` group with `cancel-in-progress: false`
and `queue: max`, and check out `github.sha`. See
[`actions/scan`](.github/actions/scan/action.yml) for its Arbitre flags,
and copy [`.github/arbitre.yaml`](.github/arbitre.yaml) to repositories that
run `arbitre` directly. List custom runner labels there under
`self-hosted-runner.labels`.

### Cross-repository work

A repository's CI does only that repository's work. On every push and pull
request the scan reads all workflows, actions and root task files, and the
scripts they name. It fails when one of them checks out, clones, fetches,
reads commits of, or dispatches workflows in another `altaywtf`, `uinaf` or
`putdotio` repository. `uses:`, packages, images and releases pass.

Put a real exception in `.github/cross-repo.txt`, one line for each file and
repository. A line that no longer matches fails too:

```text
.github/workflows/sign.yml uinaf/app The signing key may only exist here
```

It can't see a repository name computed at run time, a script fetched at run
time, a `GH_REPO` set apart from its command, or an Ansible `git` task. It reads
fixed names assigned to a variable in the same file.

## Renovate

Opt in to the shared [`renovate-config.json`](renovate-config.json):

```json
{
  "$schema": "https://docs.renovatebot.com/renovate-schema.json",
  "extends": ["github>uinaf/.github:renovate-config"]
}
```

A repository without enforced required checks sets
`"platformAutomerge": false`. A repository whose rules require up-to-date
branches sets `"rebaseWhen": "behind-base-branch"`.

Renovate opens routine updates for uinaf, putdotio and altaywtf on
Sundays from 00:00 to 05:59 Istanbul time.
`altaywtf/dotfiles` keeps its daily schedule and immediate tool updates.
Security alerts, Node and Python patch and minor updates, and initial pins
can open at any time. Existing PRs can still rebase outside the window.

Renovate waits one minute for `@uinaf/*` and `@putdotio/*` npm releases.
In pnpm workspaces with a one-day minimum, list both scopes in
`minimumReleaseAgeExclude` or installs reject those updates for a day.

Vite+ repositories with explicit Vitest, `@vitest/*`, `oxlint`, or
`@oxlint/plugins` pins extend `github>uinaf/.github:renovate-vite-plus`
instead. It derives component versions from the shared
[Vite+ mapping](renovate-vite-plus-versions.json). Standalone Vitest and
Oxlint keep the base preset.

## Release an npm package

Declare the npm package and release preset in the `stable` track of
`wax.json`. Have the workflow owner review its repository ID, package,
caller and signer in [the npm grants](release/npm-authority.json).
For this organization, pin the policy digest in [npm-policy.ts](release/npm-policy.ts).
For another organization, commit the same grant format to `release/npm-authority.json`
on `main` in its public `.github` repository. Restrict edits there to release owners.
Use the package repository's numeric ID, caller filename and the signer
`uinaf/.github/.github/workflows/publish-npm.yml`. Pin the reusable workflow by
full commit SHA in the caller. Before checking out project code, the package job
pins the whole bundled policy for `uinaf` or just the selected grant for other
owners. Jobs that recheck the policy stop on a digest mismatch. Edits to other
packages can still land during a release: `uinaf` jobs read the policy from
the pinned workflow commit, and external digests cover only the selected grant.

Retain `binding.json`, `notes.md`, `authority.json`
and the tested archives (`package.tgz`, or `SHA512SUMS` with its `.tgz`
files) together from the original run. Each writer checks
the original binding against the source commit and the pinned policy.

For a public Vite+ package with an existing immutable stable release, use
[publish-npm](.github/workflows/publish-npm.yml). Set `package` to the exact
scoped or unscoped name. Set `packageDirectory` for a workspace package,
or omit it at the repository root. Configure npm trusted publishing for the caller
file, the `release` environment and direct publication.
Keep the caller's filename: npm checks it.

**Before tagging**, `publish-npm` requests a token for each package using
the upload workflow and `release` environment. This check skips `track-policy`
archive delivery. Each package must exist and its trusted publisher must match
the repository, workflow file and environment. A token doesn't guarantee upload:
stage-only publishers also get tokens, and npm checks the archive and
`repository.url` later.

If this check fails, nothing was tagged or uploaded. Fix the trusted publisher
on npmjs.com and re-run failed jobs in the same run. A new trusted publisher
expires after 2 days without a successful publish. Delete and recreate it if expired.

**Packaging.** Define `prepublishOnly` or `prepack`. Both run if present.
A CLI can omit `exports`
if it declares `bin`. Every `exports` map must include a root export or at
least one explicit subpath, even for a CLI. The install trial imports JavaScript
and JSON, reads CSS and Markdown and checks each installed command's target
and syntax. It rejects wildcard-only maps before `test:archive` runs.
For wildcards alongside explicit exports or other consumer checks, define
`test:archive`. It receives the absolute tarball path in the read-only build
job. Failure or a changed archive stops publication.

For a package with `bin`, provide `.github/test-installed.mjs` in the caller.
Its default export runs only in the read-only packaging job. It receives the
temporary consumer directory, a helper for running installed commands and
the planned version. The helper accepts only declared commands and runs them
without network access or inherited environment variables. The test module
itself has the same access as the package build.

```js
import assert from "node:assert/strict";

export default function testInstalled(_consumer, run, version) {
  assert.equal(run("example", "--version"), version);
}
```

If the last read of `main` sees a newer commit, publication waits for the next
eligible push. GitHub reads the branch and creates the tag separately. A push
between those calls leaves the tag on the verified commit.

For tracks with the Angular preset, use a `BREAKING CHANGE:`
footer. Their Angular parser ignores `feat!:` alone. `[skip release]` and
`[release skip]` exclude a commit from version selection.

```yaml
release:
  needs: verify
  permissions:
    contents: write
    id-token: write
  uses: uinaf/.github/.github/workflows/publish-npm.yml@<sha>
```

**Retries.** Queue main pushes without cancellation. Keep the step names `Reserve npm tag`,
`Publish tested npm archive` and `Finalize npm release`. The upload jobs are
named `npm (PACKAGE)`. Wax uses the job and step names to check which writers
skipped on earlier attempts. If publication stops after tagging,
rerun failed jobs in the original run. An unfinished tag blocks later releases.
Wax permits the first upload when the tag job creates the tag in this attempt.
Attempts 2–9 can reuse an earlier reservation from the same run only if
public job history shows that every earlier attempt skipped the upload job
for that package or its `Publish tested npm archive` step.
If the reservation or history is missing, Wax waits for registry evidence
without resending the tarball. The same rule applies to attempts 10 and up
when the tag already exists. If the version stays
absent, stop. Give a maintainer the original run, artifact ID, digest and tag.
Check the npm publication history before deciding whether the upload ever started.

**Finalization.** Before creating the GitHub release, [Wax](https://github.com/uinaf/wax)
downloads the registry tarball and compares it with the tested archive.
It checks npm's signed provenance against the caller commit and pinned workflow.
`finalize-npm` checks the planner’s notes digest before writing. It compares
the immutable GitHub release body with the original notes on every attempt.

**Manual inspection.** If the pinned inspector cannot finish, preserve the original artifact and
release notes. Check the tag target against the run commit. For manual inspection,
put the artifact’s `authority.json` in the working directory beside `payload/`.
Check its SHA-256 against the `npm policy: sha256:…` line from the original tag
job. Use that pin as `POLICY` and keep the other three files inside `payload/`.
The external policy contains only the grant selected for this release.
Run a verified
[`inspect-npm`](https://github.com/uinaf/wax#readme) with that artifact
and the original run's inputs, including the original signer SHA.
Only after it returns `complete`, check for an existing GitHub release or draft.
If neither exists, a maintainer can publish the original notes on the existing
tag and verify the result with `gh release verify`. Stop on missing evidence
or a mismatch. Never move the tag or rebuild under a reserved version.

## Wait for approval before a release

Call [approve-release.yml](.github/workflows/approve-release.yml) between the
plan and the publisher. Turn on **Required reviewers** for the approval
environment. The workflow fails when the environment has no required reviewer.
GitHub creates a missing environment without protection.
Turn off **Allow administrators to bypass configured protection rules** if
administrators must wait as well.

Use a different environment from `release`. npm trusted publishing uses
`release`. GitHub asks for approval again in every job that uses a protected
environment.

Do not use a workflow-level concurrency group that queues runs. A run waiting
for approval would block every later run. The approval job cancels an older
waiting run, so a newer merge replaces it.

This gate runs only on pushes to `main`. Leave it out for
[manual runs](#release-from-a-manual-run). Approving a stale push publishes
nothing once `main` moves, except on an `onDemand` track, which publishes
the approved commit unless a newer release or tag exists.

```yaml
jobs:
  plan:
    permissions:
      contents: read
    uses: uinaf/.github/.github/workflows/plan-track.yml@<sha>

  approve:
    needs: plan
    if: needs.plan.outputs.version != ''
    permissions:
      actions: read
      contents: read
    uses: uinaf/.github/.github/workflows/approve-release.yml@<sha>
    with:
      environment: release-approval
      version: ${{ needs.plan.outputs.version }}
      notes-id: ${{ needs.plan.outputs.notes-id }}

  publish:
    needs: [plan, approve]
    permissions:
      actions: read
      attestations: read
      contents: write
    uses: uinaf/.github/.github/workflows/publish-track.yml@<sha>
    with:
      notes-id: ${{ needs.plan.outputs.notes-id }}
      binding: ${{ needs.plan.outputs.binding }}
```

This example publishes a release without archives. With archives, pass
`artifact-id` too, as in [Publish CLI archives](#publish-cli-archives).

## Release a group of npm packages

A group releases two to fifty npm packages with one version, one tag and one
GitHub release. Leave `package` empty in `wax.json` and list the names in
`packages`. Set `latest: true` on `stable` with prefix `v`, empty `assets`, and no
`packageDirectory`. The owner grant lists the same names
in `packages`. The list order does not matter; Wax uploads dependencies first.

Call `plan-track.yml` with `npm: true`. It uses the npm owner policy and
outputs `policy`. Build all archives in a separate job without secrets.
Write `payload/SHA512SUMS` with one line per archive: the lowercase SHA-512
hash, two spaces and the file name. Set the build output `digest` to the
lowercase hex SHA-512 of `payload/SHA512SUMS`. Upload the contents of
`payload/` as an artifact. For one package, use `payload/package.tgz` and set
`digest` to its SHA-512 hash instead.

For a group, compute the digest with `shasum -a 512 payload/SHA512SUMS | awk '{print $1}'`.

`previous` is empty for the first release of a repository. Follow
[Wax's steps](https://github.com/uinaf/wax/blob/main/docs/reference.md#first-npm-release)
before it: the owner creates every package on npm first.

Pass the plan outputs and build outputs to `publish-npm.yml`:
`policy`, `notes-id`, `package-id`, `binding`, `version`, `previous`,
`notes-digest` and `digest`. All are required except `previous`. The package
job checks out no project code. It verifies the policy pin, downloads both
artifacts from the same run, refuses missing, foreign, colliding or symlinked
files, then runs `wax prepare-npm`. Before the tag, a `preflight` job asks
npm for a publish token for every package. Each upload runs in a job named
`npm (PACKAGE)`, one package at a time, in dependency order. `inspect` and
`github` run only after every upload succeeds.

Request [approval](#wait-for-approval-before-a-release) only after a successful
build and before publication. Use a separate environment from `release`.
Never queue the whole workflow while waiting: that blocks later runs.
`publish-npm` queues its own work without cancellation. Without approval,
queue main pushes at workflow level (`cancel-in-progress: false`, `queue: max`).

```yaml
name: Release
on:
  push:
    branches: [main]

permissions: {}

jobs:
  plan:
    permissions:
      contents: read
    uses: uinaf/.github/.github/workflows/plan-track.yml@<sha>
    with:
      npm: true

  build:
    needs: plan
    if: needs.plan.outputs.version != ''
    runs-on: ubuntu-26.04
    timeout-minutes: 15
    permissions:
      contents: read
    outputs:
      package-id: ${{ steps.upload.outputs.artifact-id }}
      digest: ${{ steps.sums.outputs.digest }}
    steps:
      - uses: actions/checkout@<sha> # vX.Y.Z
        with:
          persist-credentials: false
      - name: Build archives into payload/
        run: pnpm run pack:npm
        env:
          VERSION: ${{ needs.plan.outputs.version }}
      - name: Write SHA512SUMS and digest
        id: sums
        run: |
          cd payload
          shasum -a 512 *.tgz > SHA512SUMS
          echo "digest=$(shasum -a 512 SHA512SUMS | awk '{print $1}')" >> "$GITHUB_OUTPUT"
      - id: upload
        uses: actions/upload-artifact@<sha> # vX.Y.Z
        with:
          name: package-${{ github.run_attempt }}
          path: payload
          if-no-files-found: error

  approve:
    needs: [plan, build]
    if: needs.plan.outputs.version != ''
    permissions:
      actions: read
      contents: read
    uses: uinaf/.github/.github/workflows/approve-release.yml@<sha>
    with:
      environment: release-approval
      version: ${{ needs.plan.outputs.version }}
      notes-id: ${{ needs.plan.outputs.notes-id }}

  publish:
    needs: [plan, build, approve]
    if: needs.plan.outputs.version != ''
    permissions:
      contents: write
      id-token: write
    uses: uinaf/.github/.github/workflows/publish-npm.yml@<sha>
    with:
      policy: ${{ needs.plan.outputs.policy }}
      notes-id: ${{ needs.plan.outputs.notes-id }}
      package-id: ${{ needs.build.outputs.package-id }}
      binding: ${{ needs.plan.outputs.binding }}
      version: ${{ needs.plan.outputs.version }}
      previous: ${{ needs.plan.outputs.previous }}
      notes-digest: ${{ needs.plan.outputs.notes-digest }}
      digest: ${{ needs.build.outputs.digest }}
```

Replace `pnpm run pack:npm` with your command to write the archives to
`payload/` with the planned version.

## Sign a macOS binary

[`actions/sign-macos`](.github/actions/sign-macos/action.yml) signs a
standalone executable in place with the uinaf Developer ID and notarizes it,
from a Linux job. It fails when Apple rejects the binary. App bundles are not
supported.

```yaml
- uses: uinaf/.github/.github/actions/sign-macos@<sha> # vX.Y.Z
  with:
    path: dist/tool
    identifier: dev.uinaf.tool
    certificate-p12-base64: ${{ secrets.APPLE_DEVELOPER_ID_CERTIFICATE_P12_BASE64 }}
    certificate-password: ${{ secrets.APPLE_DEVELOPER_ID_CERTIFICATE_PASSWORD }}
    notary-key-p8-base64: ${{ secrets.APPLE_NOTARY_API_KEY_P8_BASE64 }}
    notary-key-id: ${{ vars.APPLE_NOTARY_API_KEY_ID }}
    notary-issuer-id: ${{ vars.APPLE_NOTARY_API_ISSUER_ID }}
```

- Keep the secrets and variables in the caller's `release` Environment.
- Sign in a separate job that never runs build output, then create the archive
  and checksums from the signed file.
- Keep `identifier` stable across releases. macOS ties granted permissions to it.
- A binary that needs entitlements, such as JIT, embeds them with an ad-hoc
  signature first. The action keeps them.
- Check the signed file in the macOS job that tests the release:
  `codesign --verify --strict -vv --check-notarization -R=notarized dist/tool`.
  Without `-vv`, `codesign` accepts a broken designated requirement.
- Attest the final archives on every platform with
  [`actions/attest`](https://github.com/actions/attest).

## Changed paths

[`actions/changes`](.github/actions/changes/action.yml) takes inline filters
and returns matched names as a JSON array. Grant `pull-requests: read`.
Outside PRs, also grant `contents: read`; private callers need
`full-history: "true"` because checkout saves no credentials for later fetches.
Map names to job outputs with
`contains(fromJSON(...), 'name')` so `if:` conditions stay boolean.

## Skip jobs that already passed

On a merge push, [`actions/passed`](.github/actions/passed/action.yml) returns
a JSON array of job names that passed on the same files in this workflow's
latest PR run. Every job with that name must have passed. Other events,
no merged PR, no PR run, forks, a PR head
missing the previous base, different files, failed lookups or more than 100
jobs give `[]`, so nothing skips.

```yaml
permissions:
  actions: read
  contents: read
  pull-requests: read
steps:
  - id: passed
    uses: uinaf/.github/.github/actions/passed@<sha> # vX.Y.Z
  - if: ${{ !contains(fromJSON(steps.passed.outputs.jobs), 'verify') }}
    run: make verify
```

- Keep every step that saves a cache on `main`. Pull requests cannot read each
  other's caches.
- Keep releases, deploys and builds whose output they ship.
- Do not skip a job that runs less on a pull request than on a push, or whose
  result depends on more than the repository's files.
- Changing a pull request's base does not test it again by default. Push to it
  after such a change.

## Verify

```bash
mise run verify          # tool pins and unstaged diff whitespace
mise run --force verify  # before handoff
npm ci
npm run verify           # Renovate presets, script types and tests
```

Land changes by pull request for [workflow and preset checks](.github/workflows/verify.yml)
before [publication](.github/workflows/release.yml).

To compare Wax with [semantic-release](release/planner.fixture.ts), set
`WAX_PREVIEW` to the Wax executable's absolute path. Run
`npm ci --prefix release --ignore-scripts` and `npm run compare --prefix release`.
The comparison requires that executable and reports its SHA-256 digest,
generated merge and planned version. Set `WAX_PLANNER` to another planner's
absolute path to compare it. With only `WAX_PLANNER` set, `npm test --prefix release`
runs planner comparisons and skips checks requiring `WAX_PREVIEW`.
