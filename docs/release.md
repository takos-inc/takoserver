# Releasing Takoserver

This runbook publishes a Takoserver version: an annotated Git tag and a GitHub Release whose notes come from [CHANGELOG.md](../CHANGELOG.md), with the files in [release assets](release-assets.md). A release publishes source and assets only; it deploys nothing (Cloudflare surfaces deploy only through `bun run deploy`, see [deploy.md](deploy.md)).

Takoserver maintains its own semver stream. A green check or branch does not authorize a release; release timing is the repository owner's decision.

Release policy (2.x line):
- Publish a release candidate (`-rc.1`) as a GitHub pre-release before promoting the final version ([Promote a candidate](#5-promote-a-candidate-to-200)).
- Attach the pinned closed-graph `workerd` binary under AGPL-3.0-or-later with its notices bundle; do not attach the Workflow guard ([release assets](release-assets.md)).
- Tags are annotated and unsigned (matching `v1.0.0`).
- Published tags and assets are immutable; repair defects forward only ([Defects after release](#6-defects-after-release)).

## Version and CHANGELOG

The SemVer string (e.g. `2.0.0-rc.1`, `2.0.0`; no `v` prefix in files, `v` prefix in Git tags) must match across three places enforced by [`tests/release-version.test.ts`](../tests/release-version.test.ts):
1. `package.json` `version`
2. `info.version` in [`src/openapi.ts`](../src/openapi.ts)
3. Generated `openapi/takoserver.openapi.json` (`bun run openapi:write`)

The top `CHANGELOG.md` heading uses `## [<version>] - Unreleased` during prep and `## [<version>] - YYYY-MM-DD` for the release commit. `bun scripts/release-notes.ts <version>` rewrites repo-relative links to tag `v<version>` and refuses `Unreleased` or remaining `<!-- pending: ... -->` markers (`--allow-unreleased` previews).

## 1. Preconditions

Record each result with the exact **release commit** `X` on `main`. Use a clean clone and a short private `$RUN` directory (Unix sockets under `TMPDIR` are limited to 73 bytes), as root for native network-namespace tests, with `NODE_ENV` unset:

```sh
export REL=/absolute/path/takoserver-release
export RUN=/var/tmp/tsr
export V=2.0.0-rc.1
mkdir -p -m 0700 "$RUN/tmp" "$RUN/assets" "$RUN/native"
git -C "$REL" fetch origin main --tags
export X="$(git -C "$REL" rev-parse origin/main)"
git -C "$REL" switch --detach "$X"
test -z "$(git -C "$REL" status --porcelain)"
```

- [ ] **Version & notes:** `jq -r .version "$REL/package.json"` equals `$V`, `(cd "$REL" && bun scripts/release-notes.ts "$V")` succeeds without `--allow-unreleased`, and merged PRs since the prior tag are accounted for.
- [ ] **New tag:** `git -C "$REL" tag -l "v$V"` and `git -C "$REL" ls-remote --tags origin "refs/tags/v$V"` both print nothing.
- [ ] **CI green on `X`:** Both `Takoserver quality` and `Takoserver dependency audit` succeeded on exact commit `X`:

      ```sh
      gh run list -R takos-inc/takoserver --commit "$X" \
        --json workflowName,status,conclusion,databaseId
      ```

- [ ] **Portable gate passes locally on `X`** with pinned Bun (`.bun-version`):

      ```sh
      cd "$REL"
      env -u NODE_ENV bun install --frozen-lockfile
      env -u NODE_ENV TMPDIR="$RUN/tmp" bun run check > "$RUN/check.log" 2>&1; echo "exit=$?"
      grep -E '^ *[0-9]+ (pass|skip|fail)$' "$RUN/check.log"
      sha256sum "$RUN/check.log"
      ```

- [ ] **Native lanes pass on `X`** (Linux x86-64, `/proc`, `/usr/bin/setpriv`, OpenSSL, attached `workerd`, guard built from `X` per [Workflow execution guard](release-assets.md#workflow-execution-guard)):

      ```sh
      cd "$REL"
      export NATIVE_PATH="$(dirname "$(command -v bun)"):/usr/bin:/bin:/usr/sbin:/sbin"
      export TAKOSERVER_WORKERD_BINARY=/usr/local/libexec/takoserver/workerd-c00638f195e4a9fda4bafb07bb7b1674e4d8324d0072efbf0ea57beb0ff08e52
      export TAKOSERVER_WORKFLOW_EXECUTION_GUARD_BINARY=/usr/local/libexec/takoserver/workflow-execution-guard
      TAKOSERVER_V2_ENTRY_NATIVE=1 TAKOSERVER_NATIVE_WORKERD_PARENT_LIFETIME=1 \
        env -u NODE_ENV bun scripts/check-native-evidence.ts
      env -u NODE_ENV bun -e 'import { collectNativeEvidenceGates as gates } from "./scripts/native-evidence.ts";
        const lanes = new Set(["workerd-artifact", "workerd-parent-lifetime", "takoform-v2-bun-entry-lifecycle"]);
        for (const file of new Set(gates("tests").filter((g) => lanes.has(g.capability)).map((g) => `tests/${g.file}`)))
          console.log(file);' > "$RUN/native-files.txt"
      while read -r file; do
        unshare --net sh -c 'ip link set lo up && exec env -i PATH="$NATIVE_PATH" HOME="$HOME" TMPDIR="$RUN/tmp" \
            TAKOSERVER_WORKERD_BINARY="$TAKOSERVER_WORKERD_BINARY" \
            TAKOSERVER_WORKFLOW_EXECUTION_GUARD_BINARY="$TAKOSERVER_WORKFLOW_EXECUTION_GUARD_BINARY" \
            TAKOSERVER_V2_ENTRY_NATIVE=1 TAKOSERVER_NATIVE_WORKERD_PARENT_LIFETIME=1 \
            bun --no-env-file test --timeout 600000 "./$1"' sh "$file" \
          < /dev/null > "$RUN/native/$(basename "$file").log" 2>&1
        echo "exit=$? $file"
      done < "$RUN/native-files.txt" | tee "$RUN/native-summary.txt"
      sha256sum "$RUN/native-summary.txt" "$RUN"/native/*.log > "$RUN/native-digests.txt"
      ```

      Run `tests/selfhost-v2-ordinary-journey-native.test.ts` three times and record each result. A skipped native test counts as not run.
- [ ] **Clean-room install & v1.0.0 upgrade refusal:** Execute [First install and first use](self-host-operations.md#first-install-and-first-use) steps 1–9 on a clean host and verify refusal on a copied used `v1.0.0` data root ([Upgrading from v1.0.0](self-host-operations.md#upgrading-from-v100)).
- [ ] **No blocking security advisories** and dependency audit is green on `X`.
- [ ] **Assets ready in `$RUN/assets`:**
  - Verified `workerd-closed-graph-2026-08-11-linux-x64` ([What an operator verifies](release-assets.md#what-an-operator-verifies)) with build inputs unchanged since `8ca90e2f`:
    `git -C "$REL" diff --exit-code 8ca90e2f "$X" -- workerd ':(exclude)workerd/notices' scripts/build-workerd.ts src/workerd-artifact.ts scripts/workerd-toolchain-prerequisites.sh`
  - Regenerated [notices bundle](release-assets.md#the-notices-bundle) naming `v$V` and `$X`.
  - Guard SHA-256 measured from a `-trimpath` build at `X`.
  - Verified `SHA256SUMS`:

    ```sh
    (cd "$RUN/assets" && sha256sum workerd-closed-graph-2026-08-11-linux-x64 \
       workerd-closed-graph-2026-08-11-notices.tar.gz > SHA256SUMS && sha256sum --check SHA256SUMS)
    ```

## 2. Tag

```sh
git -C "$REL" tag -a "v$V" -m "Takoserver $V" "$X"
test "$(git -C "$REL" rev-parse "v$V^{commit}")" = "$X"
git -C "$REL" cat-file -p "v$V" | sed -n '1,2p'
git -C "$REL" push origin "refs/tags/v$V"   # never --force
```

Once pushed, the tag is permanent; any later defect is repaired forward.

## 3. GitHub Release

Generate notes from `CHANGELOG.md`, create a draft Release, upload assets without `--clobber`, review the draft, then publish:

```sh
cd "$REL"
env -u NODE_ENV bun scripts/release-notes.ts "$V" > "$RUN/notes-v$V.md"
gh release create "v$V" -R takos-inc/takoserver \
  --verify-tag --draft --prerelease \
  --title "Takoserver $V" \
  --notes-file "$RUN/notes-v$V.md"
gh release upload "v$V" -R takos-inc/takoserver \
  "$RUN/assets/workerd-closed-graph-2026-08-11-linux-x64" \
  "$RUN/assets/workerd-closed-graph-2026-08-11-notices.tar.gz" \
  "$RUN/assets/SHA256SUMS"
gh release view "v$V" -R takos-inc/takoserver --json tagName,isDraft,isPrerelease,assets
```

Publish after reviewing the draft:

```sh
# Release candidate (never latest):
gh release edit "v$V" -R takos-inc/takoserver --draft=false --prerelease --latest=false
# Final release:
gh release edit "v$V" -R takos-inc/takoserver --draft=false --prerelease=false --latest
```

## 4. Verify the Release

```sh
gh release view "v$V" -R takos-inc/takoserver --json isDraft,isPrerelease,tagName
gh api repos/takos-inc/takoserver/releases/latest --jq .tag_name
git -C "$REL" ls-remote origin "refs/tags/v$V" "refs/tags/v$V^{}"
gh release view "v$V" -R takos-inc/takoserver --json body --jq .body | diff - "$RUN/notes-v$V.md"
mkdir "$RUN/download" && gh release download "v$V" -R takos-inc/takoserver -D "$RUN/download"
(cd "$RUN/download" && sha256sum --check SHA256SUMS)
```

Verify a clean-host checkout of `v$V` with the downloaded binary answers with the release version and discovery:

```sh
curl -fsS http://127.0.0.1:8787/openapi.json | jq -r .info.version
curl -fsS http://127.0.0.1:8787/.well-known/takoform > /dev/null
```

Record the tag object, commit `X`, notes digest, check/native log digests, and asset digests in the owning release record.

## 5. Promote a Candidate to 2.0.0

1. In one PR to `main`: set `2.0.0` in `package.json` and `src/openapi.ts`, run `bun run openapi:write`, move the candidate notes into `## [2.0.0] - YYYY-MM-DD` (leaving a one-line pointer under the RC heading), and update Known Limitations and Release Assets.
2. Re-run all [Preconditions](#1-preconditions) with `V=2.0.0` (including native lanes, clean-room install, and a regenerated notices bundle naming `v2.0.0` and its commit; the `workerd` binary bytes stay identical).
3. [Tag](#2-tag) `v2.0.0`, publish the [Release](#3-github-release) without `--prerelease` and with `--latest`, and [Verify](#4-verify-the-release).
4. Update the supported-versions table in [SECURITY.md](../SECURITY.md) and add a superseding notice at the top of the RC Release notes.

## 6. Defects After Release

Never move a tag or overwrite an asset under the same filename. Repair forward:

- **Wrong notes:** Fix in `CHANGELOG.md` and update with `gh release edit --notes-file`.
- **Defective candidate or final release:** Add a top warning to its notes (mark `--prerelease` if it must stop being `latest`) and ship the fix as the next candidate or patch version.
- **Wrong or harmful asset:** Delete that asset (`gh release delete-asset "v$V" <name> -R takos-inc/takoserver --yes`), document the removal in the notes, and publish corrected bytes under the next version.
- **Security defect:** Follow [SECURITY.md](../SECURITY.md).
- **Unpublished draft error:** Fix or delete the draft (`gh release delete "v$V" --yes` leaves the tag); never reuse a tag pointing at the wrong commit.

For operators, SQLite migrations are forward-only; see [Upgrading from v1.0.0](self-host-operations.md#upgrading-from-v100), [Restore boundary](self-host-operations.md#restore-boundary), and [Update and code rollback](self-host-operations.md#update-and-code-rollback).
