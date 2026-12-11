/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { checkReleaseTarballExecBits } from '../check-release-tarball-exec-bits.mjs';
import {
  CS_ADHOC,
  CS_LINKER_SIGNED,
  CS_RUNTIME,
  applySignedMacosHelpers,
  assertSignedMacosMachOBuffer,
  inspectMachOCodeSignature,
  verifyStandaloneDarwinArchives,
  writeSignedManifest,
} from '../macos-codesign-check.mjs';

const tempDirs = [];

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

/**
 * Builds a minimal 64-bit Mach-O binary buffer with an optional
 * LC_CODE_SIGNATURE SuperBlob for deterministic cross-platform tests.
 */
function buildFakeMachO({
  signed = true,
  flags = CS_RUNTIME,
  identifier = 'qwen-session-scan',
  teamId = 'ABCD123456',
  cmsPayload = Buffer.from('fake-cms-pkcs7-signature-bytes'),
  omitCmsSlot = false,
} = {}) {
  const headerSize = 32;
  const cmdSize = signed ? 16 : 0;
  const codeLimit = 64;
  const header = Buffer.alloc(codeLimit);
  header.writeUInt32LE(0xfeedfacf, 0); // MH_MAGIC_64
  header.writeUInt32LE(0x0100000c, 4); // CPU_TYPE_ARM64
  header.writeUInt32LE(2, 12); // MH_EXECUTE
  header.writeUInt32LE(signed ? 1 : 0, 16); // ncmds
  header.writeUInt32LE(cmdSize, 20); // sizeofcmds
  if (!signed) {
    return header;
  }

  const identBuf = Buffer.from(`${identifier}\0`, 'utf8');
  const teamBuf = teamId ? Buffer.from(`${teamId}\0`, 'utf8') : Buffer.alloc(0);
  const cdHeaderSize = 52;
  const identOffset = cdHeaderSize;
  const teamOffset = teamId ? identOffset + identBuf.length : 0;
  const cdLength = identOffset + identBuf.length + teamBuf.length;
  const cdBlob = Buffer.alloc(cdLength);
  cdBlob.writeUInt32BE(0xfade0c02, 0); // CSMAGIC_CODEDIRECTORY
  cdBlob.writeUInt32BE(cdLength, 4);
  cdBlob.writeUInt32BE(0x20400, 8); // version >= 0x20200 (teamOffset)
  cdBlob.writeUInt32BE(flags, 12);
  cdBlob.writeUInt32BE(cdLength, 16); // hashOffset
  cdBlob.writeUInt32BE(identOffset, 20);
  cdBlob.writeUInt32BE(0, 24); // nSpecialSlots
  cdBlob.writeUInt32BE(0, 28); // nCodeSlots
  cdBlob.writeUInt32BE(codeLimit, 32); // codeLimit
  cdBlob.writeUInt8(32, 36); // hashSize
  cdBlob.writeUInt8(2, 37); // SHA-256
  cdBlob.writeUInt32BE(teamOffset, 48);
  identBuf.copy(cdBlob, identOffset);
  if (teamBuf.length > 0) {
    teamBuf.copy(cdBlob, teamOffset);
  }

  const blobs = [{ type: 0, data: cdBlob }];
  if (!omitCmsSlot) {
    const cmsBlob = Buffer.alloc(8 + cmsPayload.length);
    cmsBlob.writeUInt32BE(0xfade0b01, 0); // CSMAGIC_BLOBWRAPPER
    cmsBlob.writeUInt32BE(cmsBlob.length, 4);
    cmsPayload.copy(cmsBlob, 8);
    blobs.push({ type: 0x10000, data: cmsBlob });
  }

  const superHeaderSize = 12 + blobs.length * 8;
  const superLength =
    superHeaderSize + blobs.reduce((sum, b) => sum + b.data.length, 0);
  const superBlob = Buffer.alloc(superLength);
  superBlob.writeUInt32BE(0xfade0cc0, 0); // CSMAGIC_EMBEDDED_SIGNATURE
  superBlob.writeUInt32BE(superLength, 4);
  superBlob.writeUInt32BE(blobs.length, 8);
  let cursor = superHeaderSize;
  for (const [index, blob] of blobs.entries()) {
    superBlob.writeUInt32BE(blob.type, 12 + index * 8);
    superBlob.writeUInt32BE(cursor, 16 + index * 8);
    blob.data.copy(superBlob, cursor);
    cursor += blob.data.length;
  }

  header.writeUInt32LE(0x1d, headerSize); // LC_CODE_SIGNATURE
  header.writeUInt32LE(16, headerSize + 4);
  header.writeUInt32LE(codeLimit, headerSize + 8); // dataoff
  header.writeUInt32LE(superBlob.length, headerSize + 12); // datasize
  return Buffer.concat([header, superBlob]);
}

function buildUniversalMachO(slices) {
  const headerSize = 8 + slices.length * 20;
  const header = Buffer.alloc(headerSize);
  header.writeUInt32BE(0xcafebabe, 0); // FAT_MAGIC
  header.writeUInt32BE(slices.length, 4);
  let offset = headerSize;
  for (const [index, slice] of slices.entries()) {
    const entry = 8 + index * 20;
    header.writeUInt32BE(0x0100000c, entry);
    header.writeUInt32BE(0, entry + 4);
    header.writeUInt32BE(offset, entry + 8);
    header.writeUInt32BE(slice.length, entry + 12);
    header.writeUInt32BE(0, entry + 16);
    offset += slice.length;
  }
  return Buffer.concat([header, ...slices]);
}

describe('macos-codesign-check', () => {
  it('accepts a Developer ID + Hardened Runtime + CMS signed Mach-O binary', () => {
    const bin = buildFakeMachO({
      flags: CS_RUNTIME,
      teamId: 'ABCD123456',
    });
    const info = assertSignedMacosMachOBuffer(bin, {
      label: 'test-bin',
      expectedTeamId: 'ABCD123456',
    });
    expect(info.signed).toBe(true);
    expect(info.isAdhoc).toBe(false);
    expect(info.hasHardenedRuntime).toBe(true);
    expect(info.hasCmsSignature).toBe(true);
    expect(info.teamId).toBe('ABCD123456');
    expect(info.cdhash).toMatch(/^[0-9a-f]{40}$/);
  });

  it('rejects unsigned, ad-hoc, non-hardened, empty-CMS, and mismatched-team Mach-O binaries', () => {
    expect(() =>
      assertSignedMacosMachOBuffer(buildFakeMachO({ signed: false }), {
        label: 'unsigned',
      }),
    ).toThrow(/missing LC_CODE_SIGNATURE/);

    expect(() =>
      assertSignedMacosMachOBuffer(
        buildFakeMachO({
          flags: CS_ADHOC | CS_LINKER_SIGNED,
          teamId: '',
          omitCmsSlot: true,
        }),
        { label: 'adhoc' },
      ),
    ).toThrow(/ad-hoc signed/);

    expect(() =>
      assertSignedMacosMachOBuffer(buildFakeMachO({ flags: 0 }), {
        label: 'no-runtime',
      }),
    ).toThrow(/missing Hardened Runtime/);

    expect(() =>
      assertSignedMacosMachOBuffer(
        buildFakeMachO({ cmsPayload: Buffer.alloc(0) }),
        { label: 'empty-cms' },
      ),
    ).toThrow(/missing CMS cryptographic signature/);

    expect(() =>
      assertSignedMacosMachOBuffer(buildFakeMachO({ teamId: 'WRONG12345' }), {
        label: 'wrong-team',
        expectedTeamId: 'ABCD123456',
      }),
    ).toThrow(/TeamIdentifier "WRONG12345" !== expected "ABCD123456"/);
  });

  it('inspects every slice of a universal Mach-O binary and rejects partially unsigned binaries', () => {
    const good = buildFakeMachO();
    const bad = buildFakeMachO({ signed: false });
    const fat = buildUniversalMachO([good, bad]);
    const slices = inspectMachOCodeSignature(fat);
    expect(slices).toHaveLength(2);
    expect(() =>
      assertSignedMacosMachOBuffer(fat, { label: 'universal' }),
    ).toThrow(/\[slice 1\]: missing LC_CODE_SIGNATURE/);
  });

  it('writes a notarized manifest and applies verified signed macOS helpers into vendor/', () => {
    const signedDir = makeTempDir('macos-signed-');
    const vendorDir = makeTempDir('macos-vendor-');
    const rels = [
      'ripgrep/arm64-darwin/rg',
      'ripgrep/x64-darwin/rg',
      'session-scan/arm64-darwin/qwen-session-scan',
    ];
    for (const rel of rels) {
      const signedPath = join(signedDir, rel);
      const vendorPath = join(vendorDir, rel);
      mkdirSync(join(signedPath, '..'), { recursive: true });
      mkdirSync(join(vendorPath, '..'), { recursive: true });
      writeFileSync(signedPath, buildFakeMachO({ identifier: rel }));
      writeFileSync(vendorPath, buildFakeMachO({ signed: false }));
    }

    const manifest = writeSignedManifest({
      signedDir,
      submissionId: 'sub-12345',
      notarizationStatus: 'Accepted',
      expectedTeamId: 'ABCD123456',
    });
    expect(manifest.files).toHaveLength(3);

    const applied = applySignedMacosHelpers({
      signedDir,
      vendorDir,
      expectedTeamId: 'ABCD123456',
    });
    expect(applied.applied).toHaveLength(3);
    for (const rel of rels) {
      const dest = join(vendorDir, rel);
      const info = assertSignedMacosMachOBuffer(readFileSync(dest), {
        expectedTeamId: 'ABCD123456',
      });
      expect(info.teamId).toBe('ABCD123456');
      if (process.platform !== 'win32') {
        expect(statSync(dest).mode & 0o111).toBe(0o111);
      }
    }

    // Tampering with a binary after manifest generation must fail closed.
    writeFileSync(
      join(signedDir, rels[0]),
      buildFakeMachO({ identifier: 'tampered' }),
    );
    expect(() => applySignedMacosHelpers({ signedDir, vendorDir })).toThrow(
      /sha256 mismatch/,
    );

    // A downloaded manifest rewritten with a non-Accepted notary status must
    // fail closed before any digest is compared.
    writeFileSync(
      join(signedDir, 'manifest.json'),
      `${JSON.stringify({ ...manifest, notarizationStatus: 'Invalid' })}\n`,
    );
    expect(() => applySignedMacosHelpers({ signedDir, vendorDir })).toThrow(
      /not notarized/,
    );
  });

  it.skipIf(process.platform === 'win32')(
    'verifies signed macOS helpers inside standalone archives and rejects unsigned ones',
    () => {
      const root = makeTempDir('standalone-sign-');
      const stageDir = join(root, 'stage');
      const outDir = join(root, 'out');
      mkdirSync(outDir, { recursive: true });

      const buildArchive = (archiveName, entries) => {
        const pkgRoot = join(stageDir, archiveName.replace(/\.tar\.gz$/, ''));
        for (const [rel, content] of entries) {
          const full = join(pkgRoot, rel);
          mkdirSync(join(full, '..'), { recursive: true });
          writeFileSync(full, content);
          chmodSync(full, 0o755);
        }
        const res = spawnSync(
          'tar',
          [
            '-czf',
            join(outDir, archiveName),
            '-C',
            stageDir,
            archiveName.replace(/\.tar\.gz$/, ''),
          ],
          { encoding: 'utf8' },
        );
        expect(res.status, res.stderr).toBe(0);
      };

      buildArchive('qwen-code-0.29.9-darwin-arm64.tar.gz', [
        ['lib/vendor/ripgrep/arm64-darwin/rg', buildFakeMachO()],
        [
          'lib/vendor/session-scan/arm64-darwin/qwen-session-scan',
          buildFakeMachO(),
        ],
      ]);
      buildArchive('qwen-code-0.29.9-darwin-x64.tar.gz', [
        ['lib/vendor/ripgrep/x64-darwin/rg', buildFakeMachO()],
      ]);

      const verified = verifyStandaloneDarwinArchives({
        standaloneDir: outDir,
        expectedTeamId: 'ABCD123456',
      });
      expect(verified).toHaveLength(3);

      // Replace darwin-x64 archive with an ad-hoc signed rg — must fail.
      buildArchive('qwen-code-0.29.9-darwin-x64.tar.gz', [
        [
          'lib/vendor/ripgrep/x64-darwin/rg',
          buildFakeMachO({ flags: CS_ADHOC, teamId: '', omitCmsSlot: true }),
        ],
      ]);
      expect(() =>
        verifyStandaloneDarwinArchives({ standaloneDir: outDir }),
      ).toThrow(/ad-hoc signed/);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'enforces macOS signing in checkReleaseTarballExecBits when requireMacosSigning is enabled',
    () => {
      const root = makeTempDir('tarball-sign-');
      const distDir = join(root, 'dist');
      const nativeDir = join(root, 'dist-native');
      mkdirSync(distDir, { recursive: true });
      writeFileSync(
        join(distDir, 'package.json'),
        JSON.stringify({
          name: '@qwen-code/qwen-code',
          version: '1.0.0',
          optionalDependencies: {
            '@qwen-code/native-linux-x64': '1.0.0',
            '@qwen-code/native-linux-arm64': '1.0.0',
            '@qwen-code/native-darwin-arm64': '1.0.0',
            '@qwen-code/native-darwin-x64': '1.0.0',
            '@qwen-code/native-win32-x64': '1.0.0',
          },
        }),
      );

      const writeNativePkg = (id, name, os, cpu, files) => {
        const dir = join(nativeDir, id);
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          join(dir, 'package.json'),
          JSON.stringify({ name, version: '1.0.0', os: [os], cpu: [cpu] }),
        );
        for (const [rel, content, mode] of files) {
          const full = join(dir, rel);
          mkdirSync(join(full, '..'), { recursive: true });
          writeFileSync(full, content);
          if (mode !== undefined) chmodSync(full, mode);
        }
      };

      const elfStub = Buffer.from('#!/bin/sh\n');
      writeNativePkg(
        'linux-x64',
        '@qwen-code/native-linux-x64',
        'linux',
        'x64',
        [
          ['vendor/ripgrep/x64-linux/rg', elfStub, 0o755],
          ['vendor/session-scan/x64-linux/qwen-session-scan', elfStub, 0o755],
          ['vendor/landlock-run/x64-linux/qwen-landlock-run', elfStub, 0o755],
        ],
      );
      writeNativePkg(
        'linux-arm64',
        '@qwen-code/native-linux-arm64',
        'linux',
        'arm64',
        [
          ['vendor/ripgrep/arm64-linux/rg', elfStub, 0o755],
          ['vendor/session-scan/arm64-linux/qwen-session-scan', elfStub, 0o755],
          ['vendor/landlock-run/arm64-linux/qwen-landlock-run', elfStub, 0o755],
        ],
      );
      writeNativePkg(
        'win32-x64',
        '@qwen-code/native-win32-x64',
        'win32',
        'x64',
        [['vendor/ripgrep/x64-win32/rg.exe', Buffer.from('MZ'), 0o644]],
      );
      writeNativePkg(
        'darwin-arm64',
        '@qwen-code/native-darwin-arm64',
        'darwin',
        'arm64',
        [
          ['vendor/ripgrep/arm64-darwin/rg', buildFakeMachO(), 0o755],
          [
            'vendor/session-scan/arm64-darwin/qwen-session-scan',
            buildFakeMachO(),
            0o755,
          ],
        ],
      );
      writeNativePkg(
        'darwin-x64',
        '@qwen-code/native-darwin-x64',
        'darwin',
        'x64',
        [['vendor/ripgrep/x64-darwin/rg', buildFakeMachO(), 0o755]],
      );

      expect(() =>
        checkReleaseTarballExecBits(distDir, {
          requireMacosSigning: true,
          expectedTeamId: 'ABCD123456',
        }),
      ).not.toThrow();

      // Replace darwin-arm64 session-scan with ad-hoc binary — must fail when required.
      writeFileSync(
        join(
          nativeDir,
          'darwin-arm64',
          'vendor/session-scan/arm64-darwin/qwen-session-scan',
        ),
        buildFakeMachO({ flags: CS_ADHOC, teamId: '', omitCmsSlot: true }),
      );
      chmodSync(
        join(
          nativeDir,
          'darwin-arm64',
          'vendor/session-scan/arm64-darwin/qwen-session-scan',
        ),
        0o755,
      );
      expect(() =>
        checkReleaseTarballExecBits(distDir, { requireMacosSigning: true }),
      ).toThrow(/ad-hoc signed/);
      // Still passes when signing enforcement is not requested (e.g. fork/local builds).
      expect(() =>
        checkReleaseTarballExecBits(distDir, { requireMacosSigning: false }),
      ).not.toThrow();
    },
  );

  it('wires macos_native_helpers signing and notarization into release.yml without secrets: inherit', () => {
    const releaseRaw = readFileSync('.github/workflows/release.yml', 'utf8');
    const releaseYaml = parseYaml(releaseRaw);
    const signRaw = readFileSync(
      '.github/workflows/macos-native-helpers-sign.yml',
      'utf8',
    );
    const signYaml = parseYaml(signRaw);
    const signScript = readFileSync(
      '.github/scripts/sign-macos-native-helpers.sh',
      'utf8',
    );

    expect(releaseYaml.jobs.macos_native_helpers.uses).toBe(
      './.github/workflows/macos-native-helpers-sign.yml',
    );
    expect(releaseYaml.jobs.macos_native_helpers.if).toContain(
      "github.repository == 'QwenLM/qwen-code'",
    );
    expect(releaseYaml.jobs.macos_native_helpers.secrets).not.toBe('inherit');
    expect(releaseYaml.jobs.macos_native_helpers.secrets).toHaveProperty(
      'MAC_CSC_LINK',
    );
    expect(releaseYaml.jobs.macos_native_helpers.secrets).toHaveProperty(
      'APPLE_NOTARY_API_KEY_P8_BASE64',
    );
    expect(releaseYaml.jobs.build_release.needs).toContain(
      'macos_native_helpers',
    );
    expect(releaseYaml.jobs.publish.needs).toContain('macos_native_helpers');
    expect(releaseYaml.jobs.notify_failure.needs).toContain(
      'macos_native_helpers',
    );
    expect(releaseYaml.jobs.reconcile_failure.needs).toContain(
      'macos_native_helpers',
    );

    expect(signYaml.jobs.sign['runs-on']).toBe('macos-15');
    expect(signScript).toContain('--options runtime --timestamp');
    expect(signScript).toContain('xcrun notarytool submit');
    expect(signScript).toContain('write-manifest');
    expect(signScript).toContain('TeamIdentifier=${APPLE_TEAM_ID}');
  });

  it('pins the configured team ID into every publish-job signature gate', () => {
    const releaseYaml = parseYaml(
      readFileSync('.github/workflows/release.yml', 'utf8'),
    );
    // These run-release-step.sh subcommands reach a gate that defaults its
    // expected team to '' when APPLE_TEAM_ID is unset, silently dropping the
    // team-mismatch arm. They ride the publish job only: build_release is
    // pinned credential-free because it runs on PR-shared ECS hosts.
    const gatedSubcommands = [
      'build-package',
      'publish-packages',
      'verify-archives',
    ];
    const gated = [];
    for (const step of releaseYaml.jobs.publish.steps ?? []) {
      if (!gatedSubcommands.some((name) => (step.run ?? '').endsWith(name))) {
        continue;
      }
      gated.push(step.name);
      expect(step.env, step.name).toHaveProperty(
        'APPLE_TEAM_ID',
        '${{ secrets.APPLE_TEAM_ID }}',
      );
    }
    // Pins the loop to the real step set so it cannot pass vacuously.
    expect(gated).toEqual([
      'Build Bundle and Prepare Package',
      'Publish npm packages',
      'Verify Standalone Archives',
    ]);
  });
});
