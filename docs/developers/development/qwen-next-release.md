# Release the beta of the new CLI

The beta of `packages/qwen` is released with the manual workflow [`release-qwen-next.yml`](https://github.com/QwenLM/qwen-code/blob/main/.github/workflows/release-qwen-next.yml). It builds one executable for macOS arm64, Linux x64 and Linux arm64, and creates a **draft** prerelease tagged `qwen-next-v1.0.0-beta.N`. A maintainer publishes the draft by hand. Nothing goes to npm.

See the [design](https://github.com/QwenLM/qwen-code/blob/main/docs/design/2026-12-25-qwen-next-beta.md) for the background and the [user guide](../../users/qwen-next-beta.md) for installation.

## 1. Dry run

```bash
gh workflow run release-qwen-next.yml --ref main -f version=1.0.0-beta.1 -f dry_run=true
```

This builds, tests, packages and installs the executable on all three platforms, and uploads the archives as workflow artifacts for 7 days. The macOS executable gets an ad hoc signature. No signing key is used, and no tag or release is created.

The summary of the run lists the SHA-256 of each archive. To try one:

```bash
gh run download <run id> -n qwen-next-darwin-arm64
sh scripts/installation/install-qwen-next.sh --archive qwen-darwin-arm64.tar.gz --sha256 <checksum> --dir /tmp/qwen-next
/tmp/qwen-next/current/qwen
```

## 2. Create the draft

```bash
gh workflow run release-qwen-next.yml --ref main -f version=1.0.0-beta.1 -f dry_run=false
```

The macOS executable is now signed with the Developer ID and notarized, before it is tested. The run fails if the tag, a release or a draft of this version exists. If any platform fails, no draft is created. After a failure, re-run the failed jobs or start again with the same version.

The secrets are those of the Bun AOT preview: `MAC_CSC_LINK`, `MAC_CSC_KEY_PASSWORD`, `APPLE_TEAM_ID`, `APPLE_NOTARY_ISSUER_ID`, `APPLE_NOTARY_KEY_ID` and `APPLE_NOTARY_API_KEY_P8_BASE64`.

## 3. Check and publish

1. Download the assets of the draft with `gh release download qwen-next-v1.0.0-beta.1`, and check them with `shasum -a 256 -c SHA256SUMS`.
2. Install the archive on each platform with `--archive` and `--sha256`. Start a chat and `qwen serve`.
3. On macOS, check the notarization: `codesign --verify --check-notarization -R=notarized --verbose <path to qwen>`.
4. **Before the first beta, settle whether `@tencent-connect/qqbot-connector` may be distributed.** The executable contains it, and it declares its license as `UNLICENSED`. If it may not be, leave it out of the executable and build again. Do not publish while this is open.
5. Publish. This also creates the tag, on the commit the executables were built from:

   ```bash
   gh release edit qwen-next-v1.0.0-beta.1 --draft=false --prerelease --latest=false
   ```

6. Install it with `--tag`, as a user would.

## Withdraw a beta

A draft can be deleted: `gh release delete qwen-next-v1.0.0-beta.1`.

A published beta should not be replaced under the same version, because users compare checksums. Turn it back into a draft, which hides the downloads, and release the next number:

```bash
gh release edit qwen-next-v1.0.0-beta.1 --draft=true
```

Tell users to run the install script with `--rollback` or with the tag of a good version. The CLI does not update itself, so an installed beta stays until its user changes it.

## Other workflows

What a published `qwen-next-v*` prerelease and its tag start:

| Workflow                                                                                                     | Listens to                   | Result                                   |
| ------------------------------------------------------------------------------------------------------------ | ---------------------------- | ---------------------------------------- |
| `build-and-publish-image`, `docs-page-action`                                                                | Tags `v*`                    | Not started                              |
| `cd-cua-driver`, `cd-mobile-mcp`                                                                             | Tags with their own prefixes | Not started                              |
| `desktop-release`, `finalize-release`, `release-chrome-extension`, `release-sdk`, `release-vscode-companion` | Published releases           | Skipped: needs a stable release and `v*` |
| `sync-release-to-oss`                                                                                        | Published releases           | Skipped: needs `v*`                      |
| `dsw-swe-verified-release`                                                                                   | Published releases           | A short check runs, no benchmark starts  |

The listeners group their runs by tag or skip in a group of their own, so publishing a beta does not cancel a stable release run that is waiting. `scripts/tests/release-concurrency-groups.test.js` checks this.

The updater of the 0.x Bun AOT preview only reads tags that start with `bun-aot-preview-v`. `scripts/tests/release-qwen-next-workflow.test.js` fails when a new workflow listens to releases, so that it is checked, too.

## Known limits

- Bun marks ahead-of-time compilation as experimental, and it cannot cross-compile.
- An executable cannot carry a notarization ticket, so macOS looks it up online when the file was downloaded with a browser.
- Users on Windows, Intel Macs and musl cannot run the beta. Managed mode is not available in it.
- Users have to upgrade by hand.
