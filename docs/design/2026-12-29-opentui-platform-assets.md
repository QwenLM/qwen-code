# Deliver OpenTUI assets with the matching native package

[English](2026-12-29-opentui-platform-assets.md) | [简体中文](2026-12-29-opentui-platform-assets.zh-CN.md)

## Goal and scope

Every npm CLI tarball carries four OpenTUI libraries. A renderer loads one
library and needs the parser worker, grammars and runtime under the same root.
Reduce the combined download of the CLI and its selected native package.
Preserve existing platform support, the default renderer, explicit
`OTUI_ASSET_ROOT` overrides and offline startup.

## Packaging

During the existing atomic native package staging in `scripts/prepare-package.js`,
copy the allowlisted common files and one matching library into
`opentui-assets/` in each Linux and macOS x64 and arm64 package. Keep them
outside `vendor/` so SDK consumers copying native tools retain their layout.
The common files are repeated across four registry archives. Each host needs
one complete tree. Keep the validated build tree available to local and
standalone consumers and omit it from the main npm file list. Leave the
host-runtime, Windows and RISC-V package layouts unchanged.

## Startup

Before importing the renderer, `opentui-assets.ts` honors the environment,
then checks the bundle-local tree. If incomplete, use the existing native
package resolver with the CLI manifest's exact version and installation
ownership checks. Only activate a complete tree inside that package.
Never assemble a root from partial directories or download missing assets.
Check before handing off to Bun and pass the selected root to the child.
Missing assets keep the CLI on Node with Ink, or fail in strict mode. Direct
Bun launches of the npm CLI must also reject missing assets before importing
the renderer. Source and standalone layouts retain package-relative lookup.

## Acceptance

Check the CLI and native tarballs together, including executable modes.
Transfer the four native tarballs alongside the CLI in the installed tests,
verify their digests and install the matching one even before publication.
Exercise global npm and npx, with and without lifecycle scripts. Verify that
private Bun loads the selected library and highlights code. Cover missing
files, wrong versions, paths outside the package and legacy layouts. Both
packed and unpacked bytes for each supported pair must decrease.
