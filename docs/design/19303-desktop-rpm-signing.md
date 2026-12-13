# Desktop RPM signing

[English](19303-desktop-rpm-signing.md) | [简体中文](19303-desktop-rpm-signing.zh-CN.md)

## Goal

Fedora and RHEL users need to verify a downloaded RPM before installation.
The updater's detached signature authenticates the file to Tauri. RPM reads
an OpenPGP signature inside the package.

## Release flow

Official RPM builds with `dry_run=false` use the `production-release`
environment without recording a deployment. Compile the application without
signing credentials so Cargo build scripts cannot inherit them.
Pass `TAURI_SIGNING_RPM_KEY` and
`TAURI_SIGNING_RPM_KEY_PASSPHRASE` to Tauri during packaging. Tauri signs
the RPM before generating its updater signature. Changing the package after
that point would invalidate the updater signature.

Keep both secrets out of dry runs and other platforms. Block official RPM
publication if either secret is missing, signing fails, or either package
fails verification against the repository key. Ship the public key
and include it in the release checksums. Clean installation checks trust the
key in the repository. Users must verify its fingerprint and import it into
their own RPM keyring.

## Verify signing without publishing

Manually dispatch `Desktop Release` from `main` in `QwenLM/qwen-code`.
Require `qwen_code_ref=main` and pin the build to the dispatch's `github.sha`.
Use a separate prerelease version such as `0.29.10-verify.1` with
`verify_only=true`, `dry_run=false`, `draft=true`, `prerelease=true`,
`clobber=false` and `electron_bridge=false`.

Verification uses real signing credentials and Apple notarization. Require
both RPM secrets. Windows still warns when its certificate is absent. Each
runner verifies its Tauri updater signatures against the built files. Check
the Fedora and RHEL RPMs in clean containers on their respective runners.
Retain only empty filename placeholders and SHA-256 digests of verified
signatures for one day. The release manifest generator checks the layout
of all nine updater targets using those digests. This manifest cannot install
an update.

Verification has its own queue. It uploads no installers, creates no releases
or tags, leaves the stable feed and OSS untouched, and publishes nothing to
npm. It cannot validate live release uploads or OSS delivery. A normal
`dry_run` skips signing. A draft dispatched with `dry_run=false` and without
`verify_only` shares the publish queue with clobber and release runs and still
uploads installers to GitHub Releases and Actions, so `draft=true` alone is
unsuitable for confidential testing.

## Acceptance

Both distribution targets must accept packages signed by the project key
and reject an unsigned or incorrectly signed package before publication.
The updater manifest must still reference the matching signature for each
RPM. Check a dry run without release credentials. Apple signing, Windows
signing and application identifiers stay unchanged.
