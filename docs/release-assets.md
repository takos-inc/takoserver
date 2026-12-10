# Release Assets: Closed-Graph `workerd` and Workflow Guard

Native self-hosted Worker execution requires two Linux x86-64 binaries not provided by `bun install` ([Self-host operations step 1](self-host-operations.md#1-prerequisites)):
- **Closed-graph `workerd`:** Attached to GitHub Releases (`v2.0.0-rc.1` onward) under **AGPL-3.0-or-later** with its notices bundle.
- **Workflow execution guard:** Not attached; operators compile it from the release tag (`services/workflow-execution-guard`).

Nothing in this repository uploads binaries automatically; release assets are attached manually per [release.md](release.md).

## What the Host Accepts

| Binary | Variable | Verification | Platform |
| --- | --- | --- | --- |
| Closed-graph `workerd` | `TAKOSERVER_WORKERD_BINARY` | Absolute, non-symlink regular executable matching the exact SHA-256 pin below. Snapshotted into the data root and probed for closed-module-graph support; any mismatch disables Worker execution without falling back to npm `workerd`. | Linux x86-64 (glibc 2.38+) |
| Workflow execution guard | `TAKOSERVER_WORKFLOW_EXECUTION_GUARD_BINARY` | Absolute, symlink-free executable built from the same checkout (no digest pin). | Linux x86-64 |

Pinned `WORKERD_CLOSED_GRAPH_ARTIFACT` in [`src/workerd-artifact.ts`](../src/workerd-artifact.ts):

| Field | Value |
| --- | --- |
| `version` (`workerd --version`) | `2026-08-11` |
| Upstream commit | `0129b1e7aaf9afbc21cba79d215723d9839eb7a0` (`cloudflare/workerd`) |
| Upstream archive SHA-256 | `1f725582898dbdea4d59a8a71fe65bd62f3aaa7f117dd7107eed5a0d11273919` |
| `workerd/patches/closed-module-graph.patch` SHA-256 | `61b3ed73af00898cbd1032c2750aab9360b7c5508c548218890a2810bae45f45` |
| V8 dynamic-import patch SHA-256 | `3c9e787096cb68514c710cfa05966a025c10f771a472dc2babce0b5bd4a2371d` |
| Reviewed native-source identity | `c4417a4bf5e80b07c43fbd437251759dfd34313b44ccdbe27023f4b3666d11ed` |
| Bazelisk `v1.29.0` / Bazel `9.2.0` SHA-256 | `5a408715e932c0250d28bd84555f12edbf70117de42f9181691c736eacc4a992` / `7668a95db1250f12c40407251e4e203b4ec8bf39bc495d2f485b2d8c99048694` |
| Compiler | `Ubuntu clang version 20.1.8 (2ubuntu8)` |
| **Artifact SHA-256** | **`c00638f195e4a9fda4bafb07bb7b1674e4d8324d0072efbf0ea57beb0ff08e52`** |
| Platform / size | `linux/x64` · 273,943,488 bytes (ELF x86-64, dynamic `libc.so.6`/`libm.so.6`, max `GLIBC_2.38`, unstripped) |

## Attached Files

| File | Content |
| --- | --- |
| `workerd-closed-graph-2026-08-11-linux-x64` | Unmodified pinned binary matching the SHA-256 above. |
| `workerd-closed-graph-2026-08-11-notices.tar.gz` | Reproducible [notices bundle](#the-notices-bundle) (~246 KB). |
| `SHA256SUMS` | Exact `sha256sum` lines for the two files above only. |

**Build provenance & reproducibility note:** The pinned binary was built on Ubuntu 26.04 LTS x86-64 (`bun run build:workerd` from commit `8ca90e2f`, `clang 20.1.8 (2ubuntu8)`, Bazelisk `1.29.0`, Bazel `9.2.0`). Independent bit-for-bit reproduction on GitHub-hosted runners is not yet established (runner runs either hit the 120-minute limit or produced a different digest due to unpinned host environment inputs); release notes record this status.

## Licensing & Notices

- **Combined work:** Distributed as a whole under **AGPL-3.0-or-later** (`LICENSE`), combining Apache-2.0 upstream `workerd` (`0d542e0c8804e39aa7f37eb00da5a762149dc682d7829451287e11b938e94594`) with Takoserver's AGPL-3.0-or-later patches. Upstream and statically linked third-party components (V8, Cap'n Proto/KJ, ICU, BoringSSL, SQLite, libc++, Rust stdlib, 186 crates, etc.) retain their own licenses in `third-party/`.
- **Trademark:** Not an official Cloudflare build; named strictly by function and pin.
- **Corresponding Source (AGPL-3.0 §6):** This repository at `<tag>`, the pinned `cloudflare/workerd` source archive, and its Bazel dependency lockfiles.

### The notices bundle

Layout of `workerd-closed-graph-2026-08-11-notices.tar.gz`:
- `NOTICE.md` (rendered from the single `markdown` block below with `<tag>` = `v$V` and `<commit>` = `$X`)
- `LICENSE.workerd-Apache-2.0`, `LICENSE.AGPL-3.0`, `patches/closed-module-graph.patch`
- `third-party/<repo>/...`, `third-party/rust-std-1.96.0/`, `third-party/llvm-libc++-20.1.8-2ubuntu8/copyright`, and `third-party/MANUAL.md` (copied from `workerd/notices/MANUAL.md`)

`NOTICE.md` template (keep as the only `markdown` fenced block in this file):

```markdown
# workerd-closed-graph-2026-08-11-linux-x64

This file is workerd built from cloudflare/workerd commit
0129b1e7aaf9afbc21cba79d215723d9839eb7a0 (archive SHA-256
1f725582898dbdea4d59a8a71fe65bd62f3aaa7f117dd7107eed5a0d11273919) with
Takoserver's closed-module-graph patches. It is not an official Cloudflare
build. SHA-256 c00638f195e4a9fda4bafb07bb7b1674e4d8324d0072efbf0ea57beb0ff08e52.

License: the binary as a whole is distributed under the GNU Affero General
Public License, version 3 or later (LICENSE.AGPL-3.0). workerd is licensed under
the Apache License 2.0 (LICENSE.workerd-Apache-2.0). Third-party components keep
their own licenses (third-party/).

Modifications: Takos modified workerd with patches/closed-module-graph.patch
(SHA-256 61b3ed73af00898cbd1032c2750aab9360b7c5508c548218890a2810bae45f45),
which adds an opt-in APPLICATION / HOST_PRIVATE module registry policy to the
legacy and new module registries, CommonJS and Node shortcut propagation,
documentation and tests, and the V8 patch
0039-Preserve-generated-script-host-options-for-dynamic-import.patch (SHA-256
3c9e787096cb68514c710cfa05966a025c10f771a472dc2babce0b5bd4a2371d). The patch
header lists every changed file. Behaviour is unchanged when a Worker does not
set modulePolicy.

Corresponding Source:
- https://github.com/takos-inc/takoserver/tree/<tag> (commit <commit>):
  workerd/patches/, scripts/build-workerd.ts, workerd/README.md and
  src/workerd-artifact.ts, which pins every input digest;
- https://github.com/cloudflare/workerd/archive/0129b1e7aaf9afbc21cba79d215723d9839eb7a0.tar.gz,
  whose lock files pin the dependency sources Bazel fetches.

Build: `bun run build:workerd` at Takoserver commit 8ca90e2f (build inputs
identical to <commit>), 2026-10-07, Ubuntu 26.04 LTS x86-64, clang 20.1.8
(2ubuntu8), Bazelisk 1.29.0 and Bazel 9.2.0. This digest has not yet been
reproduced in a second environment.
```

Generate the bundle from the build host (`$B` = build `--state-root`, `$WORKERD_LLVM_ROOT` = compiler root, `$REL`/`$RUN`/`$V`/`$X` from [release.md](release.md#1-preconditions)) **after** fixing `$X` on `main` and **before** creating the tag:

```sh
N="$RUN/notices/workerd-closed-graph-2026-08-11-notices"
mkdir -p "$N/patches" "$N/third-party"
tar -xzOf "$B/downloads/workerd-0129b1e7aaf9afbc21cba79d215723d9839eb7a0.tar.gz" \
  workerd-0129b1e7aaf9afbc21cba79d215723d9839eb7a0/LICENSE > "$N/LICENSE.workerd-Apache-2.0"
cp "$REL/LICENSE" "$N/LICENSE.AGPL-3.0"
cp "$REL/workerd/patches/closed-module-graph.patch" "$N/patches/"
sed -n '/^```markdown$/,/^```$/{/^```/d;p}' "$REL/docs/release-assets.md" \
  | sed "s|<tag>|v$V|g; s|<commit>|$X|g" > "$N/NOTICE.md"
! grep -n '<tag>\|<commit>' "$N/NOTICE.md"

E="$(ls -d "$B"/bazel-output/*/external)"
for d in "$E"/*/; do
  name="$(basename "$d")"
  case "$name" in
    rules_rust++crate+crates_vendor__*) ;;
    @*|*.marker|rules_*|aspect_*|bazel_*|platforms*|apple_support*|*toolchain*|remotejdk*|remote_jdk*|local_*|*python*|nodejs*|*esbuild*|jq*|yq*|tar.bzl*|toml.bzl*|package_metadata*|*benchmark*|*protoc*) continue ;;
  esac
  files="$(cd "$d" && find -L . -maxdepth 2 -type f \( -iname 'LICEN[CS]E*' -o -iname 'COPYING*' -o -iname 'NOTICE*' -o -iname 'UNLICENSE*' \) | sort)"
  if [ -n "$files" ]; then
    mkdir -p "$N/third-party/$name" && printf '%s\n' "$files" | while read -r f; do (cd "$d" && cp --parents "$f" "$N/third-party/$name/"); done
  elif [ -f "$d/Cargo.toml" ]; then
    mkdir -p "$N/third-party/$name" && grep -m1 -E '^license *=' "$d/Cargo.toml" > "$N/third-party/$name/LICENSE-EXPRESSION"
  else
    echo "needs manual text: $name"
  fi
done
T="$E/rules_rust++rust+rust_linux_x86_64__x86_64-unknown-linux-gnu__stable_tools/share/doc/rust"
mkdir -p "$N/third-party/rust-std-1.96.0" "$N/third-party/llvm-libc++-20.1.8-2ubuntu8"
cp "$T/COPYRIGHT-library.html" "$N/third-party/rust-std-1.96.0/"
cp -R "$T/licenses" "$N/third-party/rust-std-1.96.0/"
cp "$WORKERD_LLVM_ROOT/usr/share/doc/libc++-20-dev/copyright" "$N/third-party/llvm-libc++-20.1.8-2ubuntu8/"
cp "$REL/workerd/notices/MANUAL.md" "$N/third-party/MANUAL.md"

find "$N" -type d -exec chmod 0755 {} + && find "$N" -type f -exec chmod 0644 {} +
(cd "$RUN/notices" && LC_ALL=C tar --format=gnu --sort=name --owner=0 --group=0 --numeric-owner \
  --mtime=2026-08-11 -cf - workerd-closed-graph-2026-08-11-notices | gzip -9 -n \
  > "$RUN/assets/workerd-closed-graph-2026-08-11-notices.tar.gz")
```

## What an operator verifies

After downloading the release files into an empty directory alongside a checkout of the same tag:

```sh
sha256sum --check SHA256SUMS
grep -o 'sha256: "[0-9a-f]\{64\}"' /path/to/takoserver/src/workerd-artifact.ts
ldd --version | head -n 1   # glibc 2.38+
chmod 0755 workerd-closed-graph-2026-08-11-linux-x64
./workerd-closed-graph-2026-08-11-linux-x64 --version   # workerd 2026-08-11
```

Install root-owned at mode `0755`, set `TAKOSERVER_WORKERD_BINARY`, and verify Worker Forms appear in the Host catalog after the startup closed-graph capability probe passes.

## Building from Source

### `workerd`

Full reference: [`workerd/README.md`](../workerd/README.md). Requires Linux x86-64, `clang 20.1.8 (2ubuntu8)` + `libc++/lld` (`WORKERD_LLVM_ROOT`), and Bazelisk `v1.29.0`:

```sh
BAZELISK="$TOOLS/bazelisk-1.29.0" \
WORKERD_LLVM_ROOT=/absolute/compiler-root \
bun run build:workerd -- \
  --state-root /absolute/private/workerd-build \
  --jobs 2 --memory-mb 8192
```

### Workflow execution guard

Zero external Go dependencies; build reproducibly from the release checkout with pinned Go `1.26.11`:

```sh
cd services/workflow-execution-guard
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 GOTOOLCHAIN=go1.26.11 \
  go build -trimpath -buildvcs=false -ldflags=-buildid= \
  -o /usr/local/libexec/takoserver/workflow-execution-guard ./cmd/workflow-execution-guard
go version -m /usr/local/libexec/takoserver/workflow-execution-guard
```
