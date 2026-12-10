/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GOLDEN_MANIFEST_SCHEMA,
  GOLDEN_PROFILE_NAMES,
  PROFILE_DEFAULT_SIZE_MIB,
  assertCleanExtractedRootfsTree,
  buildGoldenExt4Image,
  deriveExt4GuestImage,
  normalizeImageTargetPath,
  sanitizeGoldenRootfsTree,
  validateRootfsTarArchive,
  verifyGoldenRootfsTools,
} from '../verify-pr-vm-image.mjs';

const IMAGE_CLI = fileURLToPath(
  new URL('../verify-pr-vm-image.mjs', import.meta.url),
);

const cleanups = [];

function makeTempDir(prefix = 'vimg-') {
  const envTmp = process.env.TMPDIR;
  const base =
    envTmp && existsSync(envTmp)
      ? envTmp
      : existsSync('/tmp')
        ? '/tmp'
        : tmpdir();
  const dir = realpathSync(mkdtempSync(join(base, prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function writeExecutable(filePath, content) {
  writeFileSync(filePath, content, { mode: 0o755 });
  chmodSync(filePath, 0o755);
}

/**
 * Creates a fake `debugfs` executable that speaks the batched `-f` (`stat`)
 * and `-w -f` (inject) protocol, recording every executed write command so
 * tests can verify exact `mkdir`, `rm`, `write`, `symlink`, `mode`, `uid`, and
 * `gid` commands.
 */
function makeFakeDebugfs(
  binPath,
  {
    existingTypes = { '/': 'directory', '/opt': 'directory' },
    recordCommandsTo = null,
    injectStderr = '',
    statStderr = '',
    onWriteHook = '',
  } = {},
) {
  const typeCases = Object.entries(existingTypes)
    .map(
      ([p, t]) =>
        `        "${p}") printf "Inode: 12   Type: ${t}    Mode:  0755\\n" ;;`,
    )
    .join('\n');
  writeExecutable(
    binPath,
    [
      '#!/bin/sh',
      'set -eu',
      'echo "debugfs 1.47.2 (1-Jan-2025)" >&2',
      'if [ "$1" = "-f" ]; then',
      statStderr ? `  printf '%s\\n' ${JSON.stringify(statStderr)} >&2` : '',
      '  CMD_FILE="$2"',
      '  while IFS= read -r line; do',
      '    printf "debugfs: %s\\n" "$line"',
      '    case "$line" in',
      '      stat\\ *)',
      '        P=$(printf "%s" "$line" | sed -e \'s|^stat "||\' -e \'s|"$||\')',
      '        case "$P" in',
      typeCases,
      '          *) printf "%s: File not found by ext2_lookup\\n" "$P" >&2 ;;',
      '        esac',
      '        ;;',
      '    esac',
      '  done < "$CMD_FILE"',
      '  exit 0',
      'fi',
      'if [ "$1" = "-w" ] && [ "$2" = "-f" ]; then',
      recordCommandsTo ? `  cp "$3" "${recordCommandsTo}"` : '',
      onWriteHook,
      injectStderr
        ? `  printf '%s\\n' ${JSON.stringify(injectStderr)} >&2`
        : '',
      '  exit 0',
      'fi',
      'exit 2',
    ]
      .filter(Boolean)
      .join('\n') + '\n',
  );
}

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()();
  }
});

describe('verify-pr-vm-image offline golden ext4 derivation', () => {
  const tarCreatePrefix =
    process.platform === 'darwin' ? ['--no-xattrs', '--no-mac-metadata'] : [];
  const tarCreateEnv =
    process.platform === 'darwin'
      ? { ...process.env, COPYFILE_DISABLE: '1' }
      : process.env;

  it('validates and normalizes in-image target paths', () => {
    expect(normalizeImageTargetPath('/opt/qwen/guest-runner.py')).toBe(
      '/opt/qwen/guest-runner.py',
    );
    expect(() => normalizeImageTargetPath('opt/qwen/file')).toThrow(
      /invalid guest image target path/,
    );
    expect(() => normalizeImageTargetPath('/init')).toThrow(
      /nested below a top-level directory/,
    );
    expect(() => normalizeImageTargetPath('/opt/../etc/passwd')).toThrow(
      /must not traverse/,
    );
    expect(() => normalizeImageTargetPath('/opt/qwen/\0bad')).toThrow(
      /invalid guest image target path/,
    );
    expect(() => normalizeImageTargetPath('/opt/qwen/a\\b')).toThrow(
      /invalid guest image target path/,
    );
    expect(() => normalizeImageTargetPath('/opt/qwen/a"b"c')).toThrow(
      /invalid guest image target path/,
    );
  });

  it.skipIf(process.platform === 'win32')(
    'derives an independent ext4 copy via debugfs -w with explicit 0:0 ownership and modes without mutating golden source, and enforces safety guards',
    () => {
      const root = makeTempDir('vimg-drv-');
      const approved = join(root, 'approved');
      const outside = join(root, 'outside');
      const vault = join(approved, 'vault');
      mkdirSync(approved, { mode: 0o700 });
      mkdirSync(outside, { mode: 0o700 });
      mkdirSync(vault, { mode: 0o700 });

      const golden = join(root, 'golden-rootfs.ext4');
      writeFileSync(golden, 'readonly-golden-ext4-image-bytes', {
        mode: 0o444,
      });
      const goldenSha = sha256File(golden);

      const cmdLog = join(root, 'inject-cmds.txt');
      const fakeDebugfs = join(root, 'fake-debugfs');
      makeFakeDebugfs(fakeDebugfs, {
        existingTypes: { '/': 'directory', '/opt': 'directory' },
        recordCommandsTo: cmdLog,
      });
      const fakeResize2fs = join(root, 'fake-resize2fs');
      writeExecutable(
        fakeResize2fs,
        [
          '#!/bin/sh',
          'set -eu',
          'SZ=$(wc -c < "$2" | tr -d " ")',
          'if [ "$SZ" != "67108864" ]; then echo "unexpected size=$SZ" >&2; exit 1; fi',
        ].join('\n') + '\n',
      );
      const fakeTune2fs = join(root, 'fake-tune2fs');
      writeExecutable(fakeTune2fs, '#!/bin/sh\nexit 0\n');

      const workloadSrc = join(root, 'my-workload.sh');
      writeFileSync(workloadSrc, '#!/bin/sh\necho hi\n', { mode: 0o644 });
      chmodSync(workloadSrc, 0o644);

      // 1. Happy path derivation with image growth (64 MiB) + 0644 workload -> 0755 + uid/gid 0
      const outImg = join(approved, 'derived', 'guest.ext4');
      const result = deriveExt4GuestImage({
        baseImagePath: golden,
        expectedBaseSha256: goldenSha,
        outputImagePath: outImg,
        approvedRoots: [approved],
        vaultDir: vault,
        extraFiles: [
          {
            srcPath: workloadSrc,
            target: '/opt/qwen/workload.sh',
            mode: 0o755,
          },
        ],
        imageSizeMib: 64,
        debugfsBin: fakeDebugfs,
        resize2fsBin: fakeResize2fs,
        tune2fsBin: fakeTune2fs,
        tempParentDir: root,
      });

      expect(result.outputImagePath).toBe(outImg);
      expect(result.imageBytes).toBe(64 * 1024 * 1024);
      expect(result.baseImageSha256).toBe(goldenSha);
      expect(result.baseImageUnchanged).toBe(true);
      expect(sha256File(golden)).toBe(goldenSha);
      expect(existsSync(outImg)).toBe(true);
      expect(result.injectedFiles.map((f) => f.target)).toEqual([
        '/opt/qwen/guest-vsock.py',
        '/opt/qwen/guest-runner.py',
        '/opt/poc/init',
        '/opt/qwen/workload.sh',
      ]);
      expect(
        result.injectedFiles.find((f) => f.target === '/opt/qwen/workload.sh')
          ?.mode,
      ).toBe('755');
      const cmds = readFileSync(cmdLog, 'utf8');
      expect(cmds).toContain('mkdir "/opt/poc"');
      expect(cmds).toContain('set_inode_field "/opt/poc" uid 0');
      expect(cmds).toContain('set_inode_field "/opt/poc" gid 0');
      expect(cmds).toContain('set_inode_field "/opt/poc/init" mode 0100755');
      expect(cmds).toContain('set_inode_field "/opt/poc/init" uid 0');
      expect(cmds).toContain('set_inode_field "/opt/poc/init" gid 0');
      expect(cmds).toContain(
        'set_inode_field "/opt/qwen/workload.sh" mode 0100755',
      );
      expect(cmds).toContain('set_inode_field "/opt/qwen/workload.sh" uid 0');

      // 2. Refuses overwrite, wrong expectedBaseSha256, outside approvedRoots, vaultDir, symlink & hardlink sources
      expect(() =>
        deriveExt4GuestImage({
          baseImagePath: golden,
          outputImagePath: outImg,
          approvedRoots: [approved],
          debugfsBin: fakeDebugfs,
          tune2fsBin: fakeTune2fs,
        }),
      ).toThrow(/refusing to overwrite/);

      expect(() =>
        deriveExt4GuestImage({
          baseImagePath: golden,
          expectedBaseSha256: '0'.repeat(64),
          outputImagePath: join(approved, 'bad-sha.ext4'),
          approvedRoots: [approved],
          debugfsBin: fakeDebugfs,
          tune2fsBin: fakeTune2fs,
        }),
      ).toThrow(/SHA-256 mismatch/);

      expect(() =>
        deriveExt4GuestImage({
          baseImagePath: golden,
          outputImagePath: join(outside, 'esc.ext4'),
          approvedRoots: [approved],
          debugfsBin: fakeDebugfs,
          tune2fsBin: fakeTune2fs,
        }),
      ).toThrow(/outside approvedRoots/);

      const vaultLink = join(approved, 'vault-link');
      symlinkSync(vault, vaultLink);
      expect(() =>
        deriveExt4GuestImage({
          baseImagePath: golden,
          outputImagePath: join(vault, 'in-vault.ext4'),
          approvedRoots: [approved],
          vaultDir: vaultLink,
          debugfsBin: fakeDebugfs,
          tune2fsBin: fakeTune2fs,
        }),
      ).toThrow(/must not reside inside vaultDir/);

      const symBase = join(root, 'sym-golden.ext4');
      symlinkSync(golden, symBase);
      expect(() =>
        deriveExt4GuestImage({
          baseImagePath: symBase,
          outputImagePath: join(approved, 'from-sym.ext4'),
          approvedRoots: [approved],
          debugfsBin: fakeDebugfs,
          tune2fsBin: fakeTune2fs,
        }),
      ).toThrow(/must not be a symlink/);

      const hardBase = join(root, 'hard-golden.ext4');
      linkSync(golden, hardBase);
      expect(() =>
        deriveExt4GuestImage({
          baseImagePath: hardBase,
          outputImagePath: join(approved, 'from-hard.ext4'),
          approvedRoots: [approved],
          debugfsBin: fakeDebugfs,
          tune2fsBin: fakeTune2fs,
        }),
      ).toThrow(/single-link regular file/);
      rmSync(hardBase);

      // 3. CLI derive works end to end (with and without --size-mib) and rejects bad arguments with exit 2
      const cliOut = join(approved, 'cli-derived.ext4');
      const cliOk = spawnSync(
        process.execPath,
        [
          IMAGE_CLI,
          'derive',
          '--base',
          golden,
          '--expected-base-sha256',
          goldenSha,
          '--out',
          cliOut,
          '--approved-root',
          approved,
          '--workload',
          workloadSrc,
          '--debugfs-bin',
          fakeDebugfs,
          '--tune2fs-bin',
          fakeTune2fs,
        ],
        { encoding: 'utf8' },
      );
      expect(cliOk.status, cliOk.stderr).toBe(0);
      expect(JSON.parse(cliOk.stdout).outputImagePath).toBe(cliOut);
      expect(lstatSync(cliOut).isFile()).toBe(true);

      const cliMissing = spawnSync(
        process.execPath,
        [IMAGE_CLI, 'derive', '--base', '--out'],
        { encoding: 'utf8' },
      );
      expect(cliMissing.status).toBe(2);
      expect(cliMissing.stderr).toMatch(/missing value for --base/);

      const cliBadSize = spawnSync(
        process.execPath,
        [
          IMAGE_CLI,
          'derive',
          '--base',
          golden,
          '--out',
          join(approved, 'z.ext4'),
          '--approved-root',
          approved,
          '--size-mib',
          '0',
        ],
        { encoding: 'utf8' },
      );
      expect(cliBadSize.status).toBe(2);
      expect(cliBadSize.stderr).toMatch(/positive integer/);
    },
    15_000,
  );

  it.skipIf(process.platform === 'win32')(
    'blocks in-image ancestor symlinks (/opt, /opt/qwen, /opt/python), unlinks leaf file symlinks, rejects corrupt images, supports spaced tempParentDir and symlinked tools, and adds ENOSPC hint',
    () => {
      const root = makeTempDir('vimg-sec-');
      const approved = join(root, 'approved');
      mkdirSync(approved, { mode: 0o700 });

      const golden = join(root, 'golden-rootfs.ext4');
      writeFileSync(golden, 'readonly-golden-ext4-image-bytes', {
        mode: 0o444,
      });
      const fakeTune2fs = join(root, 'fake-tune2fs');
      writeExecutable(fakeTune2fs, '#!/bin/sh\nexit 0\n');

      // 1. In-image symlink at /opt/qwen must be refused before any write
      const symQwenDebugfs = join(root, 'sym-qwen-debugfs');
      makeFakeDebugfs(symQwenDebugfs, {
        existingTypes: {
          '/': 'directory',
          '/opt': 'directory',
          '/opt/qwen': 'symlink',
        },
      });
      expect(() =>
        deriveExt4GuestImage({
          baseImagePath: golden,
          outputImagePath: join(approved, 'sym-qwen.ext4'),
          approvedRoots: [approved],
          debugfsBin: symQwenDebugfs,
          tune2fsBin: fakeTune2fs,
          tempParentDir: root,
        }),
      ).toThrow(/traverses symlink inside image: \/opt\/qwen/);
      expect(existsSync(join(approved, 'sym-qwen.ext4'))).toBe(false);

      // 2. In-image ancestor symlink at /opt must be refused
      const symOptDebugfs = join(root, 'sym-opt-debugfs');
      makeFakeDebugfs(symOptDebugfs, {
        existingTypes: { '/': 'directory', '/opt': 'symlink' },
      });
      expect(() =>
        deriveExt4GuestImage({
          baseImagePath: golden,
          outputImagePath: join(approved, 'sym-opt.ext4'),
          approvedRoots: [approved],
          debugfsBin: symOptDebugfs,
          tune2fsBin: fakeTune2fs,
          tempParentDir: root,
        }),
      ).toThrow(/traverses symlink inside image: \/opt/);

      // 3. In-image symlink at /opt/python during --bundle-host-python must be refused
      const symPyDebugfs = join(root, 'sym-py-debugfs');
      makeFakeDebugfs(symPyDebugfs, {
        existingTypes: {
          '/': 'directory',
          '/opt': 'directory',
          '/opt/python': 'symlink',
        },
      });
      const fakeLdd = join(root, 'fake-ldd');
      const fakePyBin = join(root, 'fake-python3');
      const fakePyStdlib = join(root, 'fake-stdlib');
      writeExecutable(fakeLdd, '#!/bin/sh\nexit 0\n');
      writeExecutable(fakePyBin, '#!/bin/sh\nexit 0\n');
      mkdirSync(fakePyStdlib, { mode: 0o700 });
      expect(() =>
        deriveExt4GuestImage({
          baseImagePath: golden,
          outputImagePath: join(approved, 'sym-py.ext4'),
          approvedRoots: [approved],
          bundleHostPython: true,
          pythonBin: fakePyBin,
          pythonLibDir: fakePyStdlib,
          lddBin: fakeLdd,
          debugfsBin: symPyDebugfs,
          tune2fsBin: fakeTune2fs,
          tempParentDir: root,
        }),
      ).toThrow(/traverses symlink inside image: \/opt\/python/);

      // 4. Leaf file symlink at /opt/qwen/guest-vsock.py is unlinked via `rm` before `write`
      const leafCmdLog = join(root, 'leaf-cmds.txt');
      const leafSymDebugfs = join(root, 'leaf-sym-debugfs');
      makeFakeDebugfs(leafSymDebugfs, {
        existingTypes: {
          '/': 'directory',
          '/opt': 'directory',
          '/opt/qwen': 'directory',
          '/opt/qwen/guest-vsock.py': 'symlink',
        },
        recordCommandsTo: leafCmdLog,
      });
      const leafOut = join(approved, 'leaf-safe.ext4');
      deriveExt4GuestImage({
        baseImagePath: golden,
        outputImagePath: leafOut,
        approvedRoots: [approved],
        debugfsBin: leafSymDebugfs,
        tune2fsBin: fakeTune2fs,
        tempParentDir: root,
      });
      expect(existsSync(leafOut)).toBe(true);
      const leafCmds = readFileSync(leafCmdLog, 'utf8');
      expect(leafCmds).toContain('rm "/opt/qwen/guest-vsock.py"');

      // 5. Corrupt/non-ext4 image (bad magic stderr or missing root /) fails closed
      const badMagicDebugfs = join(root, 'bad-magic-debugfs');
      makeFakeDebugfs(badMagicDebugfs, {
        existingTypes: {},
        statStderr:
          'Bad magic number in super-block while trying to open image',
      });
      expect(() =>
        deriveExt4GuestImage({
          baseImagePath: golden,
          outputImagePath: join(approved, 'bad-magic.ext4'),
          approvedRoots: [approved],
          debugfsBin: badMagicDebugfs,
          tune2fsBin: fakeTune2fs,
          tempParentDir: root,
        }),
      ).toThrow(/debugfs image inspection failed/);

      const emptyRootDebugfs = join(root, 'empty-root-debugfs');
      makeFakeDebugfs(emptyRootDebugfs, { existingTypes: {} });
      expect(() =>
        deriveExt4GuestImage({
          baseImagePath: golden,
          outputImagePath: join(approved, 'empty-root.ext4'),
          approvedRoots: [approved],
          debugfsBin: emptyRootDebugfs,
          tune2fsBin: fakeTune2fs,
          tempParentDir: root,
        }),
      ).toThrow(/root \/ is not a valid ext4 directory/);

      // 6. debugfs -w ENOSPC stderr error cleans temp files and adds --size-mib hint
      const enospcDebugfs = join(root, 'enospc-debugfs');
      makeFakeDebugfs(enospcDebugfs, {
        existingTypes: { '/': 'directory', '/opt': 'directory' },
        injectStderr: 'write: EXT2_ET_BLOCK_ALLOC_FAIL while writing file',
      });
      const failDir = join(approved, 'fail-check');
      expect(() =>
        deriveExt4GuestImage({
          baseImagePath: golden,
          outputImagePath: join(failDir, 'enospc.ext4'),
          approvedRoots: [approved],
          debugfsBin: enospcDebugfs,
          tune2fsBin: fakeTune2fs,
          tempParentDir: root,
        }),
      ).toThrow(/try a larger --size-mib/);
      expect(existsSync(join(failDir, 'enospc.ext4'))).toBe(false);
      expect(readdirSync(failDir)).toEqual([]);

      // 7. Spaced tempParentDir + symlinked debugfs binary both work cleanly
      const spaceParent = join(root, 'temp dir with spaces');
      mkdirSync(spaceParent, { mode: 0o700 });
      const okDebugfs = join(root, 'ok-debugfs');
      const okCmdLog = join(root, 'spaced-cmds.txt');
      makeFakeDebugfs(okDebugfs, {
        existingTypes: { '/': 'directory', '/opt': 'directory' },
        recordCommandsTo: okCmdLog,
      });
      const symlinkDebugfs = join(root, 'debugfs-link');
      symlinkSync(okDebugfs, symlinkDebugfs);
      const spacedOut = join(approved, 'derived-spaced', 'guest.ext4');
      const spacedRes = deriveExt4GuestImage({
        baseImagePath: golden,
        outputImagePath: spacedOut,
        approvedRoots: [approved],
        debugfsBin: symlinkDebugfs,
        tune2fsBin: fakeTune2fs,
        tempParentDir: spaceParent,
      });
      expect(existsSync(spacedRes.outputImagePath)).toBe(true);
      expect(readFileSync(okCmdLog, 'utf8')).toMatch(
        /write ".*temp dir with spaces.*staged\/inject-0"/,
      );

      // 8. Quote-bearing tempParentDir fails closed in escapeDebugfsArg (R4-3)
      const quoteParent = join(root, 'bad"quote');
      mkdirSync(quoteParent, { mode: 0o700 });
      expect(() =>
        deriveExt4GuestImage({
          baseImagePath: golden,
          outputImagePath: join(approved, 'quote-tmp.ext4'),
          approvedRoots: [approved],
          debugfsBin: okDebugfs,
          tune2fsBin: fakeTune2fs,
          tempParentDir: quoteParent,
        }),
      ).toThrow(/must not contain quotes/);
      expect(existsSync(join(approved, 'quote-tmp.ext4'))).toBe(false);

      // 9. Truncated ext4 source image + --size-mib 48 MUST fail closed BEFORE truncateSync/resize2fs
      const resizeMarker = join(root, 'resize-should-not-run');
      const guardResize2fs = join(root, 'guard-resize2fs');
      writeExecutable(
        guardResize2fs,
        `#!/bin/sh\nprintf "ran" > "${resizeMarker}"\nexit 0\n`,
      );
      const makeTruncatedExt4 = (filePath, { blocksLo, blocksHi = 0 }) => {
        const buf = Buffer.alloc(4096, 0);
        // ext4 superblock at offset 1024: magic 0xef53, 4 KiB blocks (s_log_block_size = 2)
        buf.writeUInt32LE(blocksLo, 1024 + 0x04);
        buf.writeUInt32LE(2, 1024 + 0x18);
        buf.writeUInt16LE(0xef53, 1024 + 0x38);
        if (blocksHi > 0) {
          buf.writeUInt32LE(0x80, 1024 + 0x60);
          buf.writeUInt32LE(blocksHi, 1024 + 0x150);
        }
        writeFileSync(filePath, buf, { mode: 0o444 });
      };
      const trunc32 = join(root, 'truncated-32m.ext4');
      makeTruncatedExt4(trunc32, { blocksLo: 8192 }); // declares 32 MiB in 4 KiB file
      const truncOut32 = join(approved, 'trunc-32-out.ext4');
      expect(() =>
        deriveExt4GuestImage({
          baseImagePath: trunc32,
          outputImagePath: truncOut32,
          approvedRoots: [approved],
          imageSizeMib: 48,
          debugfsBin: okDebugfs,
          resize2fsBin: guardResize2fs,
          tune2fsBin: fakeTune2fs,
          tempParentDir: root,
        }),
      ).toThrow(/baseImagePath is truncated/);
      expect(existsSync(truncOut32)).toBe(false);
      expect(existsSync(resizeMarker)).toBe(false);

      const trunc64 = join(root, 'truncated-64bit.ext4');
      makeTruncatedExt4(trunc64, { blocksLo: 0, blocksHi: 1 }); // 64-bit ext4 declaring 16 TiB
      const truncOut64 = join(approved, 'trunc-64-out.ext4');
      expect(() =>
        deriveExt4GuestImage({
          baseImagePath: trunc64,
          outputImagePath: truncOut64,
          approvedRoots: [approved],
          imageSizeMib: 48,
          debugfsBin: okDebugfs,
          resize2fsBin: guardResize2fs,
          tune2fsBin: fakeTune2fs,
          tempParentDir: root,
        }),
      ).toThrow(/baseImagePath is truncated/);
      expect(existsSync(truncOut64)).toBe(false);

      // 10. R5-1: Padded container file (64 MiB container whose ext4 superblock declares 32 MiB):
      // --size-mib 48 must grow (NOT refuse as shrinking) and --size-mib 64 MUST invoke resize2fs.
      const paddedBase = join(root, 'padded-64m-declares-32m.ext4');
      const padBuf = Buffer.alloc(64 * 1024 * 1024, 0);
      padBuf.writeUInt32LE(8192, 1024 + 0x04); // 32 MiB declared
      padBuf.writeUInt32LE(2, 1024 + 0x18); // 4096-byte blocks
      padBuf.writeUInt16LE(0xef53, 1024 + 0x38);
      writeFileSync(paddedBase, padBuf, { mode: 0o444 });
      const resizeCallsLog = join(root, 'padded-resize.log');
      const trackingResize = join(root, 'tracking-resize2fs');
      writeExecutable(
        trackingResize,
        `#!/bin/sh\nwc -c < "$2" | tr -d " " >> "${resizeCallsLog}"\n`,
      );
      const pad48Out = join(approved, 'pad-48m.ext4');
      const pad48Res = deriveExt4GuestImage({
        baseImagePath: paddedBase,
        outputImagePath: pad48Out,
        approvedRoots: [approved],
        imageSizeMib: 48,
        debugfsBin: okDebugfs,
        resize2fsBin: trackingResize,
        tune2fsBin: fakeTune2fs,
        tempParentDir: root,
      });
      expect(pad48Res.imageBytes).toBe(48 * 1024 * 1024);
      const pad64Out = join(approved, 'pad-64m.ext4');
      const pad64Res = deriveExt4GuestImage({
        baseImagePath: paddedBase,
        outputImagePath: pad64Out,
        approvedRoots: [approved],
        imageSizeMib: 64,
        debugfsBin: okDebugfs,
        resize2fsBin: trackingResize,
        tune2fsBin: fakeTune2fs,
        tempParentDir: root,
      });
      expect(pad64Res.imageBytes).toBe(64 * 1024 * 1024);
      // Omitting imageSizeMib on a padded container preserves the container without invoking resize2fs
      const padKeepOut = join(approved, 'pad-keep.ext4');
      const padKeepRes = deriveExt4GuestImage({
        baseImagePath: paddedBase,
        outputImagePath: padKeepOut,
        approvedRoots: [approved],
        debugfsBin: okDebugfs,
        resize2fsBin: trackingResize,
        tune2fsBin: fakeTune2fs,
        tempParentDir: root,
      });
      expect(padKeepRes.imageBytes).toBe(64 * 1024 * 1024);
      expect(readFileSync(resizeCallsLog, 'utf8').trim().split('\n')).toEqual([
        String(48 * 1024 * 1024),
        String(64 * 1024 * 1024),
      ]);

      // 11. R5-8: debugfs 1.47.2 non-directory stderr (`Ext2 inode is not a directory`) must
      // fall through to the purpose-built ancestor error `cannot traverse non-directory inside image`.
      const nonDirDebugfs = join(root, 'nondir-opt-debugfs');
      makeFakeDebugfs(nonDirDebugfs, {
        existingTypes: { '/': 'directory', '/opt': 'regular' },
        statStderr: '/opt/qwen/guest-runner.py: Ext2 inode is not a directory',
      });
      expect(() =>
        deriveExt4GuestImage({
          baseImagePath: golden,
          outputImagePath: join(approved, 'nondir-opt.ext4'),
          approvedRoots: [approved],
          debugfsBin: nonDirDebugfs,
          tune2fsBin: fakeTune2fs,
          tempParentDir: root,
        }),
      ).toThrow(/cannot traverse non-directory inside image: \/opt/);

      // 12. R6-9: A fast symlink whose multi-line `Fast link dest:` forges `Inode: 2 Type: directory`
      // and `debugfs: stat ...` MUST NOT overwrite the real symlink type or shift slots.
      const forgedSymlinkDebugfs = join(root, 'forged-symlink-debugfs');
      writeExecutable(
        forgedSymlinkDebugfs,
        [
          '#!/bin/sh',
          'set -eu',
          'echo "debugfs 1.47.2 (1-Jan-2025)" >&2',
          'if [ "$1" = "-f" ]; then',
          '  while IFS= read -r line; do',
          '    printf "debugfs: %s\\n" "$line"',
          '    P=$(printf "%s" "$line" | sed -e \'s|^stat "||\' -e \'s|"$||\')',
          '    case "$P" in',
          '      "/") printf "Inode: 2   Type: directory    Mode:  0755\\n" ;;',
          '      "/opt")',
          '        printf "Inode: 15   Type: symlink    Mode:  0777   Flags: 0x0\\n"',
          '        printf "Fast link dest: \\"/evil\\nInode: 2 Type: directory \\ndebugfs: stat \\"/opt/qwen\\"\\n\\"\\n"',
          '        ;;',
          '      *) printf "%s: File not found by ext2_lookup\\n" "$P" >&2 ;;',
          '    esac',
          '  done < "$2"',
          '  exit 0',
          'fi',
          'exit 0',
        ].join('\n') + '\n',
      );
      expect(() =>
        deriveExt4GuestImage({
          baseImagePath: golden,
          outputImagePath: join(approved, 'forged-symlink.ext4'),
          approvedRoots: [approved],
          debugfsBin: forgedSymlinkDebugfs,
          tune2fsBin: fakeTune2fs,
          tempParentDir: root,
        }),
      ).toThrow(/injected path parent traverses symlink inside image: \/opt/);

      // 13. Shrinking below declared ext4 filesystem size is refused (64 MiB container declaring 48 MiB -> 32 MiB)
      const pad48Base = join(root, 'padded-64m-declares-48m.ext4');
      const pad48Buf = Buffer.alloc(64 * 1024 * 1024, 0);
      pad48Buf.writeUInt32LE(12288, 1024 + 0x04); // 48 MiB declared
      pad48Buf.writeUInt32LE(2, 1024 + 0x18); // 4096-byte blocks
      pad48Buf.writeUInt16LE(0xef53, 1024 + 0x38);
      writeFileSync(pad48Base, pad48Buf, { mode: 0o444 });
      expect(() =>
        deriveExt4GuestImage({
          baseImagePath: pad48Base,
          outputImagePath: join(approved, 'shrink-refused.ext4'),
          approvedRoots: [approved],
          imageSizeMib: 32,
          debugfsBin: okDebugfs,
          tune2fsBin: fakeTune2fs,
          tempParentDir: root,
        }),
      ).toThrow(
        /smaller than baseImagePath filesystem.*shrinking is not supported/,
      );
    },
    20_000,
  );

  it.skipIf(process.platform === 'win32')(
    'pins vault input exclusions, --bundle-host-python dynload regular+symlink scan, golden mutation guard, concurrent output EEXIST, and mid-copy injected mutation',
    () => {
      const root = makeTempDir('vimg-r3-');
      const approved = join(root, 'approved');
      const vault = join(root, 'vault');
      mkdirSync(approved, { mode: 0o700 });
      mkdirSync(vault, { mode: 0o700 });

      const golden = join(root, 'golden.ext4');
      writeFileSync(golden, 'golden-bytes', { mode: 0o444 });
      const fakeTune2fs = join(root, 'fake-tune2fs');
      writeExecutable(fakeTune2fs, '#!/bin/sh\nexit 0\n');
      const fakeDebugfs = join(root, 'fake-debugfs');
      const pyCmdLog = join(root, 'py-cmds.txt');
      makeFakeDebugfs(fakeDebugfs, {
        existingTypes: { '/': 'directory', '/opt': 'directory' },
        recordCommandsTo: pyCmdLog,
      });

      // 1. Vault exclusion on baseImagePath, extraFiles[].srcPath, and pythonLibDir
      const vaultBase = join(vault, 'base.ext4');
      writeFileSync(vaultBase, 'vault-base', { mode: 0o444 });
      expect(() =>
        deriveExt4GuestImage({
          baseImagePath: vaultBase,
          outputImagePath: join(approved, 'from-vault-base.ext4'),
          approvedRoots: [approved],
          vaultDir: vault,
          debugfsBin: fakeDebugfs,
          tune2fsBin: fakeTune2fs,
          tempParentDir: root,
        }),
      ).toThrow(/must not reside inside vaultDir/);

      const vaultExtra = join(vault, 'extra.sh');
      writeFileSync(vaultExtra, '#!/bin/sh\necho hi\n', { mode: 0o644 });
      expect(() =>
        deriveExt4GuestImage({
          baseImagePath: golden,
          outputImagePath: join(approved, 'from-vault-extra.ext4'),
          approvedRoots: [approved],
          vaultDir: vault,
          extraFiles: [
            {
              srcPath: vaultExtra,
              target: '/opt/qwen/workload.sh',
              mode: 0o755,
            },
          ],
          debugfsBin: fakeDebugfs,
          tune2fsBin: fakeTune2fs,
          tempParentDir: root,
        }),
      ).toThrow(/must not reside inside vaultDir/);

      const vaultPyLib = join(vault, 'pylib');
      mkdirSync(vaultPyLib, { mode: 0o700 });
      const dummyPy = join(root, 'dummy-py');
      const dummyLdd = join(root, 'dummy-ldd');
      writeExecutable(dummyPy, '#!/bin/sh\nexit 0\n');
      writeExecutable(dummyLdd, '#!/bin/sh\nexit 0\n');
      expect(() =>
        deriveExt4GuestImage({
          baseImagePath: golden,
          outputImagePath: join(approved, 'from-vault-pylib.ext4'),
          approvedRoots: [approved],
          vaultDir: vault,
          bundleHostPython: true,
          pythonBin: dummyPy,
          pythonLibDir: vaultPyLib,
          lddBin: dummyLdd,
          debugfsBin: fakeDebugfs,
          tune2fsBin: fakeTune2fs,
          tempParentDir: root,
        }),
      ).toThrow(/must not reside inside vaultDir/);

      // 2. Argument-sensitive fake ldd + regular AND symlinked lib-dynload/*.so entries
      const pyDir = join(root, 'dyn-py');
      const pyStdlib = join(pyDir, 'python3.12');
      const pyDynload = join(pyStdlib, 'lib-dynload');
      const fakeLibs = join(pyDir, 'syslibs');
      mkdirSync(pyDynload, { recursive: true, mode: 0o700 });
      mkdirSync(fakeLibs, { recursive: true, mode: 0o700 });
      writeFileSync(join(pyStdlib, 'os.py'), '# stdlib\n');
      const regMod = join(pyDynload, '_socket.so');
      const realSslTarget = join(pyDir, 'real-ssl.so');
      const symMod = join(pyDynload, '_ssl.so');
      writeFileSync(regMod, 'elf-socket');
      writeFileSync(realSslTarget, 'elf-ssl');
      symlinkSync(realSslTarget, symMod);

      const libPy = join(fakeLibs, 'libpy.so.1.0');
      const libSock = join(fakeLibs, 'libsock.so.2.0');
      const libSsl = join(fakeLibs, 'libssl.so.3.0');
      writeFileSync(libPy, 'py');
      writeFileSync(libSock, 'sock');
      writeFileSync(libSsl, 'ssl');
      const hostPyBin = join(pyDir, 'python3.12-bin');
      writeExecutable(hostPyBin, '#!/bin/sh\nexit 0\n');
      const argLdd = join(pyDir, 'arg-ldd');
      writeExecutable(
        argLdd,
        [
          '#!/bin/sh',
          'case "$1" in',
          `  *python3.12-bin) echo "  libpy.so.1 => ${libPy} (0x0)" ;;`,
          `  *_socket.so) echo "  libsock.so.2 => ${libSock} (0x0)" ;;`,
          `  *_ssl.so) echo "  libssl.so.3 => ${libSsl} (0x0)" ;;`,
          'esac',
        ].join('\n') + '\n',
      );
      const dynOut = join(approved, 'dyn-bundled.ext4');
      const dynRes = deriveExt4GuestImage({
        baseImagePath: golden,
        outputImagePath: dynOut,
        approvedRoots: [approved],
        bundleHostPython: true,
        pythonBin: hostPyBin,
        pythonLibDir: pyStdlib,
        lddBin: argLdd,
        debugfsBin: fakeDebugfs,
        tune2fsBin: fakeTune2fs,
        tempParentDir: root,
      });
      expect(dynRes.bundledLibraries).toEqual([
        'libpy.so.1.0',
        'libsock.so.2.0',
        'libssl.so.3.0',
      ]);
      const pyCmds = readFileSync(pyCmdLog, 'utf8');
      expect(pyCmds).toContain(
        'symlink "/opt/python/bin/python3" "python3.12-bin"',
      );
      expect(pyCmds).toContain(
        'set_inode_field "/opt/python/bin/python3" uid 0',
      );
      expect(pyCmds).toContain('"/opt/python/lib/libpy.so.1.0"');
      expect(pyCmds).toContain('"/opt/python/lib/libsock.so.2.0"');
      expect(pyCmds).toContain('"/opt/python/lib/libssl.so.3.0"');

      // 3. Golden mutation mid-derivation fails closed BEFORE publishing output
      const mutGolden = join(root, 'mutating-golden.ext4');
      writeFileSync(mutGolden, 'original-golden', { mode: 0o644 });
      const mutDebugfs = join(root, 'mutating-debugfs');
      makeFakeDebugfs(mutDebugfs, {
        existingTypes: { '/': 'directory', '/opt': 'directory' },
        onWriteHook: `printf "tampered-golden" > "${mutGolden}"`,
      });
      const mutOut = join(approved, 'mut-out.ext4');
      expect(() =>
        deriveExt4GuestImage({
          baseImagePath: mutGolden,
          outputImagePath: mutOut,
          approvedRoots: [approved],
          debugfsBin: mutDebugfs,
          tune2fsBin: fakeTune2fs,
          tempParentDir: root,
        }),
      ).toThrow(/golden baseImagePath changed digest/);
      expect(existsSync(mutOut)).toBe(false);

      // 4. Concurrent output creation is never clobbered (atomic linkSync EEXIST)
      const raceOut = join(approved, 'race-out.ext4');
      const raceDebugfs = join(root, 'racing-debugfs');
      makeFakeDebugfs(raceDebugfs, {
        existingTypes: { '/': 'directory', '/opt': 'directory' },
        onWriteHook: `printf "existing-precious" > "${raceOut}"`,
      });
      expect(() =>
        deriveExt4GuestImage({
          baseImagePath: golden,
          outputImagePath: raceOut,
          approvedRoots: [approved],
          debugfsBin: raceDebugfs,
          tune2fsBin: fakeTune2fs,
          tempParentDir: root,
        }),
      ).toThrow(/already exists/);
      expect(readFileSync(raceOut, 'utf8')).toBe('existing-precious');

      // 5. R5-3 + R6-deferred: Re-deriving a base that already has /opt/python/{old.txt,custom.cfg,sub/old2.txt}
      // with extraFiles under /opt/python/custom.cfg and /opt/python/sub/new.cfg MUST:
      // - rm old files + rmdir /opt/python/sub + rmdir /opt/python
      // - emit mkdir /opt/python AND mkdir /opt/python/sub AFTER rmdir /opt/python
      // - NOT emit a stale duplicate rm /opt/python/custom.cfg before write
      const rederiveCmdLog = join(root, 'rederive-py.log');
      const rederiveDebugfs = join(root, 'rederive-debugfs');
      writeExecutable(
        rederiveDebugfs,
        [
          '#!/bin/sh',
          'set -eu',
          'echo "debugfs 1.47.2 (1-Jan-2025)" >&2',
          'if [ "$1" = "-f" ]; then',
          '  if grep -q "^ls -p" "$2"; then',
          '    if grep -q \'^cd "/opt/python/sub"\' "$2"; then',
          '      printf "[pwd]   INODE: 22  PATH: /opt/python/sub\\n"',
          '      printf "/22/040755/0/0/.//\\n"',
          '      printf "/23/100644/0/0/old2.txt/4/\\n"',
          '    else',
          '      printf "[pwd]   INODE: 20  PATH: /opt/python\\n"',
          '      printf "/20/040755/0/0/.//\\n"',
          '      printf "/21/100644/0/0/old.txt/4/\\n"',
          '      printf "/24/100644/0/0/custom.cfg/4/\\n"',
          '      printf "/22/040755/0/0/sub/0/\\n"',
          '    fi',
          '    exit 0',
          '  fi',
          '  while IFS= read -r line; do',
          '    printf "debugfs: %s\\n" "$line"',
          '    case "$line" in',
          '      stat\\ *)',
          '        P=$(printf "%s" "$line" | sed -e \'s|^stat "||\' -e \'s|"$||\')',
          '        case "$P" in',
          '          "/"|"/opt"|"/opt/python"|"/opt/python/sub") printf "Inode: 12   Type: directory    Mode:  0755\\n" ;;',
          '          "/opt/python/custom.cfg") printf "Inode: 24   Type: regular    Mode:  0644\\n" ;;',
          '          *) printf "%s: File not found by ext2_lookup\\n" "$P" >&2 ;;',
          '        esac ;;',
          '    esac',
          '  done < "$2"',
          '  exit 0',
          'fi',
          'if [ "$1" = "-w" ] && [ "$2" = "-f" ]; then',
          `  cp "$3" "${rederiveCmdLog}"`,
          '  exit 0',
          'fi',
          'exit 2',
        ].join('\n') + '\n',
      );
      const pyExtraCfg = join(root, 'py-custom.cfg');
      writeFileSync(pyExtraCfg, 'ok=1\n', { mode: 0o644 });
      deriveExt4GuestImage({
        baseImagePath: golden,
        outputImagePath: join(approved, 'rederive-py.ext4'),
        approvedRoots: [approved],
        bundleHostPython: true,
        pythonBin: hostPyBin,
        pythonLibDir: pyStdlib,
        lddBin: argLdd,
        extraFiles: [
          {
            srcPath: pyExtraCfg,
            target: '/opt/python/custom.cfg',
            mode: 0o644,
          },
          {
            srcPath: pyExtraCfg,
            target: '/opt/python/sub/new.cfg',
            mode: 0o644,
          },
        ],
        debugfsBin: rederiveDebugfs,
        tune2fsBin: fakeTune2fs,
        tempParentDir: root,
      });
      const rederiveCmds = readFileSync(rederiveCmdLog, 'utf8');
      const rmdirIdx = rederiveCmds.indexOf('rmdir "/opt/python"');
      const mkdirIdx = rederiveCmds.indexOf('mkdir "/opt/python"', rmdirIdx);
      const mkdirSubIdx = rederiveCmds.indexOf(
        'mkdir "/opt/python/sub"',
        mkdirIdx,
      );
      expect(rederiveCmds).toContain('rm "/opt/python/old.txt"');
      expect(rederiveCmds).toContain('rm "/opt/python/sub/old2.txt"');
      expect(rederiveCmds).toContain('rmdir "/opt/python/sub"');
      expect(rmdirIdx).toBeGreaterThan(-1);
      expect(mkdirIdx).toBeGreaterThan(rmdirIdx);
      expect(mkdirSubIdx).toBeGreaterThan(mkdirIdx);
      const customRmMatches = rederiveCmds.match(
        /^rm "\/opt\/python\/custom\.cfg"$/gm,
      );
      expect(customRmMatches?.length).toBe(1);

      // 5b. listImageSubtree rejects a forged `[pwd] PATH: /etc` outside /opt/python
      const forgedPwdDebugfs = join(root, 'forged-pwd-debugfs');
      writeExecutable(
        forgedPwdDebugfs,
        [
          '#!/bin/sh',
          'set -eu',
          'echo "debugfs 1.47.2 (1-Jan-2025)" >&2',
          'if [ "$1" = "-f" ]; then',
          '  if grep -q "^ls -p" "$2"; then',
          '    printf "[pwd]   INODE: 2  PATH: /etc\\n"',
          '    printf "/99/100644/0/0/passwd/10/\\n"',
          '    exit 0',
          '  fi',
          '  while IFS= read -r line; do',
          '    printf "debugfs: %s\\n" "$line"',
          '    P=$(printf "%s" "$line" | sed -e \'s|^stat "||\' -e \'s|"$||\')',
          '    case "$P" in',
          '      "/"|"/opt"|"/opt/python") printf "Inode: 12   Type: directory    Mode:  0755\\n" ;;',
          '      *) printf "%s: File not found by ext2_lookup\\n" "$P" >&2 ;;',
          '    esac',
          '  done < "$2"',
          '  exit 0',
          'fi',
          'exit 0',
        ].join('\n') + '\n',
      );
      expect(() =>
        deriveExt4GuestImage({
          baseImagePath: golden,
          outputImagePath: join(approved, 'forged-pwd.ext4'),
          approvedRoots: [approved],
          bundleHostPython: true,
          pythonBin: hostPyBin,
          pythonLibDir: pyStdlib,
          lddBin: argLdd,
          debugfsBin: forgedPwdDebugfs,
          tune2fsBin: fakeTune2fs,
          tempParentDir: root,
        }),
      ).toThrow(/debugfs subtree pwd mismatch/);

      // 6. R5-6: listImageSubtree fails closed on unparseable/newline-split ls -p output
      const badLsDebugfs = join(root, 'bad-ls-debugfs');
      writeExecutable(
        badLsDebugfs,
        [
          '#!/bin/sh',
          'set -eu',
          'echo "debugfs 1.47.2 (1-Jan-2025)" >&2',
          'if [ "$1" = "-f" ]; then',
          '  if grep -q "^ls -p" "$2"; then',
          '    printf "[pwd]   INODE: 20  PATH: /opt/python\\n"',
          '    printf "/21/100644/0/0/new\\nline.txt/0/\\n"',
          '    exit 0',
          '  fi',
          '  while IFS= read -r line; do',
          '    printf "debugfs: %s\\n" "$line"',
          '    case "$line" in',
          '      stat\\ *)',
          '        P=$(printf "%s" "$line" | sed -e \'s|^stat "||\' -e \'s|"$||\')',
          '        case "$P" in',
          '          "/"|"/opt"|"/opt/python") printf "Inode: 12   Type: directory    Mode:  0755\\n" ;;',
          '          *) printf "%s: File not found by ext2_lookup\\n" "$P" >&2 ;;',
          '        esac ;;',
          '    esac',
          '  done < "$2"',
          '  exit 0',
          'fi',
          'exit 0',
        ].join('\n') + '\n',
      );
      expect(() =>
        deriveExt4GuestImage({
          baseImagePath: golden,
          outputImagePath: join(approved, 'bad-ls.ext4'),
          approvedRoots: [approved],
          bundleHostPython: true,
          pythonBin: hostPyBin,
          pythonLibDir: pyStdlib,
          lddBin: argLdd,
          debugfsBin: badLsDebugfs,
          tune2fsBin: fakeTune2fs,
          tempParentDir: root,
        }),
      ).toThrow(/unparseable debugfs ls -p entry/);

      // 7. R5-5: ldd `=> not found` and unexpected stderr both fail closed
      const missingLdd = join(root, 'missing-ldd');
      writeExecutable(
        missingLdd,
        '#!/bin/sh\necho "  libmissing.so.1 => not found"\n',
      );
      expect(() =>
        deriveExt4GuestImage({
          baseImagePath: golden,
          outputImagePath: join(approved, 'missing-lib.ext4'),
          approvedRoots: [approved],
          bundleHostPython: true,
          pythonBin: hostPyBin,
          pythonLibDir: pyStdlib,
          lddBin: missingLdd,
          debugfsBin: fakeDebugfs,
          tune2fsBin: fakeTune2fs,
          tempParentDir: root,
        }),
      ).toThrow(/missing shared library.*libmissing\.so\.1/);

      const stderrLdd = join(root, 'stderr-ldd');
      writeExecutable(
        stderrLdd,
        '#!/bin/sh\necho "ldd: warning: broken ELF header" >&2\nexit 0\n',
      );
      expect(() =>
        deriveExt4GuestImage({
          baseImagePath: golden,
          outputImagePath: join(approved, 'stderr-ldd.ext4'),
          approvedRoots: [approved],
          bundleHostPython: true,
          pythonBin: hostPyBin,
          pythonLibDir: pyStdlib,
          lddBin: stderrLdd,
          debugfsBin: fakeDebugfs,
          tune2fsBin: fakeTune2fs,
          tempParentDir: root,
        }),
      ).toThrow(/ldd failed for/);

      // 8. R5-4: Escaping/absolute symlinks in host stdlib are materialized if valid files
      // and fail closed if dangling.
      const escPyRoot = join(root, 'esc-py');
      const escStdlib = join(escPyRoot, 'python3.12');
      mkdirSync(join(escStdlib, 'sub'), { recursive: true, mode: 0o700 });
      const hostSite = join(root, 'host-sitecustomize.py');
      const hostExt = join(escPyRoot, 'outside-lib.so');
      writeFileSync(hostSite, '# site\n');
      writeFileSync(hostExt, 'so-bytes');
      symlinkSync(hostSite, join(escStdlib, 'sitecustomize.py'));
      symlinkSync('../../outside-lib.so', join(escStdlib, 'sub', 'ext.so'));
      const escCmdLog = join(root, 'esc-py-cmds.txt');
      const escDebugfs = join(root, 'esc-debugfs');
      makeFakeDebugfs(escDebugfs, {
        existingTypes: { '/': 'directory', '/opt': 'directory' },
        recordCommandsTo: escCmdLog,
      });
      deriveExt4GuestImage({
        baseImagePath: golden,
        outputImagePath: join(approved, 'esc-py-ok.ext4'),
        approvedRoots: [approved],
        bundleHostPython: true,
        pythonBin: hostPyBin,
        pythonLibDir: escStdlib,
        lddBin: argLdd,
        debugfsBin: escDebugfs,
        tune2fsBin: fakeTune2fs,
        tempParentDir: root,
      });
      const escCmds = readFileSync(escCmdLog, 'utf8');
      expect(escCmds).toContain(
        '"/opt/python/lib/python3.12/sitecustomize.py"',
      );
      expect(escCmds).not.toContain(
        'symlink "/opt/python/lib/python3.12/sitecustomize.py"',
      );
      expect(escCmds).not.toContain(
        'symlink "/opt/python/lib/python3.12/sub/ext.so"',
      );

      // Escaping symlink pointing into vaultDir is refused before staging
      const vaultTarget = join(vault, 'secret-py.py');
      writeFileSync(vaultTarget, 'SECRET=1\n');
      const vaultSymStdlib = join(root, 'vault-sym-stdlib');
      mkdirSync(vaultSymStdlib, { mode: 0o700 });
      symlinkSync(vaultTarget, join(vaultSymStdlib, 'leak.py'));
      expect(() =>
        deriveExt4GuestImage({
          baseImagePath: golden,
          outputImagePath: join(approved, 'esc-py-vault.ext4'),
          approvedRoots: [approved],
          vaultDir: vault,
          bundleHostPython: true,
          pythonBin: hostPyBin,
          pythonLibDir: vaultSymStdlib,
          lddBin: argLdd,
          debugfsBin: escDebugfs,
          tune2fsBin: fakeTune2fs,
          tempParentDir: root,
        }),
      ).toThrow(
        /bundled Python symlink target must not reside inside vaultDir/,
      );

      // Dangling escaping symlink fails closed
      symlinkSync('/nonexistent/dangling-target', join(escStdlib, 'bad.py'));
      expect(() =>
        deriveExt4GuestImage({
          baseImagePath: golden,
          outputImagePath: join(approved, 'esc-py-dangling.ext4'),
          approvedRoots: [approved],
          bundleHostPython: true,
          pythonBin: hostPyBin,
          pythonLibDir: escStdlib,
          lddBin: argLdd,
          debugfsBin: escDebugfs,
          tune2fsBin: fakeTune2fs,
          tempParentDir: root,
        }),
      ).toThrow(/bundled Python symlink escapes \/opt\/python/);
    },
    20_000,
  );

  it.skipIf(process.platform === 'win32')(
    'succeeds cleanly and leaves nlink=1 with no temp residue when the first temp unlinkSync after linkSync throws EBUSY, and fails closed if an injected source mutates between pre-hash and staging',
    async () => {
      const root = makeTempDir('vimg-ebusy-');
      const approved = join(root, 'approved');
      mkdirSync(approved, { mode: 0o700 });
      const golden = join(root, 'golden.ext4');
      writeFileSync(golden, 'golden-ebusy', { mode: 0o444 });
      const fakeTune2fs = join(root, 'fake-tune2fs');
      writeExecutable(fakeTune2fs, '#!/bin/sh\nexit 0\n');
      const fakeDebugfs = join(root, 'fake-debugfs');
      makeFakeDebugfs(fakeDebugfs, {
        existingTypes: { '/': 'directory', '/opt': 'directory' },
      });

      // 1. Transient EBUSY on first temp unlinkSync after linkSync still succeeds
      let injectedEbusy = false;
      vi.resetModules();
      vi.doMock('node:fs', async () => {
        const actual = await vi.importActual('node:fs');
        return {
          ...actual,
          unlinkSync(target) {
            if (
              !injectedEbusy &&
              typeof target === 'string' &&
              /\.derive\.\d+\.\d+\.tmp$/.test(target)
            ) {
              injectedEbusy = true;
              const err = new Error(`EBUSY: resource busy: ${target}`);
              err.code = 'EBUSY';
              throw err;
            }
            return actual.unlinkSync(target);
          },
        };
      });
      const outPath = join(approved, 'ebusy-out.ext4');
      let result;
      try {
        const imgMod = await import('../verify-pr-vm-image.mjs');
        result = imgMod.deriveExt4GuestImage({
          baseImagePath: golden,
          outputImagePath: outPath,
          approvedRoots: [approved],
          debugfsBin: fakeDebugfs,
          tune2fsBin: fakeTune2fs,
          tempParentDir: root,
        });
      } finally {
        vi.doUnmock('node:fs');
        vi.resetModules();
      }
      expect(injectedEbusy).toBe(true);
      expect(result.outputImagePath).toBe(outPath);
      expect(result.imageSha256).toBe(sha256File(outPath));
      expect(lstatSync(outPath).nlink).toBe(1);
      expect(readdirSync(approved)).toEqual(['ebusy-out.ext4']);

      // 2. Injected source mutated between pre-hash and staging copy fails closed
      const mutableExtra = join(root, 'mutable-wl.sh');
      writeFileSync(mutableExtra, '#!/bin/sh\necho original\n', {
        mode: 0o644,
      });
      const mutResize = join(root, 'mut-resize2fs');
      writeExecutable(
        mutResize,
        `#!/bin/sh\nprintf "#!/bin/sh\\necho tampered\\n" > "${mutableExtra}"\n`,
      );
      const mutOut = join(approved, 'mut-extra.ext4');
      expect(() =>
        deriveExt4GuestImage({
          baseImagePath: golden,
          outputImagePath: mutOut,
          approvedRoots: [approved],
          imageSizeMib: 32,
          extraFiles: [
            {
              srcPath: mutableExtra,
              target: '/opt/qwen/workload.sh',
              mode: 0o755,
            },
          ],
          debugfsBin: fakeDebugfs,
          resize2fsBin: mutResize,
          tune2fsBin: fakeTune2fs,
          tempParentDir: root,
        }),
      ).toThrow(/changed content between pre-hash and copy/);
      expect(existsSync(mutOut)).toBe(false);

      // 3. R6-6: Change-and-revert race on baseImagePath during copyFileSync (tmpOut
      // receives substituted bytes while baseImagePath still holds original bytes at
      // final afterBase re-hash) MUST fail closed before publication.
      const swapOut = join(approved, 'swap-revert.ext4');
      let swappedDuringCopy = false;
      vi.resetModules();
      vi.doMock('node:fs', async () => {
        const actual = await vi.importActual('node:fs');
        return {
          ...actual,
          copyFileSync(src, dst, ...rest) {
            if (
              !swappedDuringCopy &&
              typeof dst === 'string' &&
              /\.derive\.\d+\.\d+\.tmp$/.test(dst)
            ) {
              swappedDuringCopy = true;
              actual.writeFileSync(dst, 'SUBSTITUTED-EVIL-BYTES-abcdef');
              return;
            }
            return actual.copyFileSync(src, dst, ...rest);
          },
        };
      });
      try {
        const imgMod = await import('../verify-pr-vm-image.mjs');
        expect(() =>
          imgMod.deriveExt4GuestImage({
            baseImagePath: golden,
            outputImagePath: swapOut,
            approvedRoots: [approved],
            debugfsBin: fakeDebugfs,
            tune2fsBin: fakeTune2fs,
            tempParentDir: root,
          }),
        ).toThrow(/golden baseImagePath changed during copy/);
      } finally {
        vi.doUnmock('node:fs');
        vi.resetModules();
      }
      expect(swappedDuringCopy).toBe(true);
      expect(existsSync(swapOut)).toBe(false);
    },
    15_000,
  );

  it.skipIf(process.platform === 'win32')(
    'builds a D8-sanitized golden ext4 image from a rootfs tar, enforces tar safety & tool requirements, and emits a golden manifest',
    () => {
      const root = makeTempDir('vimg-gold-');
      const approved = join(root, 'approved');
      const vault = join(approved, 'vault');
      const outside = join(root, 'outside');
      const stage = join(root, 'stage-rootfs');
      mkdirSync(approved, { mode: 0o700 });
      mkdirSync(vault, { mode: 0o700 });
      mkdirSync(outside, { mode: 0o700 });

      // Simulate a Debian Bookworm usrmerge rootfs (/bin -> usr/bin, /sbin -> usr/sbin)
      mkdirSync(join(stage, 'usr', 'local', 'bin'), { recursive: true });
      mkdirSync(join(stage, 'usr', 'local', 'lib', 'qwen'), {
        recursive: true,
      });
      mkdirSync(join(stage, 'usr', 'bin'), { recursive: true });
      mkdirSync(join(stage, 'usr', 'sbin'), { recursive: true });
      mkdirSync(join(stage, 'etc', 'ssh'), { recursive: true });
      mkdirSync(join(stage, 'var', 'lib', 'dbus'), { recursive: true });
      mkdirSync(join(stage, 'var', 'lib', 'systemd'), { recursive: true });
      mkdirSync(join(stage, 'run'), { recursive: true });
      mkdirSync(join(stage, 'root', '.qwen'), { recursive: true });
      mkdirSync(join(stage, 'home', 'node', '.ssh'), { recursive: true });
      mkdirSync(join(stage, 'tmp'), { recursive: true });
      symlinkSync('usr/bin', join(stage, 'bin'));
      symlinkSync('usr/sbin', join(stage, 'sbin'));

      writeExecutable(
        join(stage, 'usr', 'local', 'bin', 'node'),
        '#!/bin/sh\n',
      );
      writeExecutable(
        join(stage, 'usr', 'local', 'lib', 'qwen', 'cli.js'),
        '#!/usr/bin/env node\n',
      );
      symlinkSync(
        '../lib/qwen/cli.js',
        join(stage, 'usr', 'local', 'bin', 'qwen'),
      );
      writeExecutable(join(stage, 'usr', 'bin', 'git'), '#!/bin/sh\n');
      writeExecutable(join(stage, 'usr', 'bin', 'python3'), '#!/bin/sh\n');
      writeExecutable(join(stage, 'usr', 'bin', 'busybox'), '#!/bin/sh\n');
      writeExecutable(join(stage, 'usr', 'sbin', 'ip'), '#!/bin/sh\n');

      // Plant D8 identity & credential artifacts that must be scrubbed
      writeFileSync(join(stage, 'etc', 'machine-id'), 'stale-machine-id\n');
      writeFileSync(
        join(stage, 'var', 'lib', 'dbus', 'machine-id'),
        'dbus-id\n',
      );
      writeFileSync(
        join(stage, 'etc', 'ssh', 'ssh_host_ed25519_key'),
        'PRIVATE\n',
      );
      writeFileSync(
        join(stage, 'var', 'lib', 'systemd', 'random-seed'),
        'stale-seed\n',
      );
      writeFileSync(join(stage, '.dockerenv'), '');
      writeFileSync(join(stage, 'run', '.containerenv'), '');
      writeFileSync(
        join(stage, 'root', '.qwen', 'settings.json'),
        '{"apiKey":"leak"}\n',
      );
      writeFileSync(join(stage, 'home', 'node', '.ssh', 'id_rsa'), 'PRIVATE\n');
      writeFileSync(join(stage, 'tmp', 'leftover.tmp'), 'junk\n');

      const rootfsTar = join(root, 'golden-rootfs.tar');
      const tarRes = spawnSync(
        'tar',
        [...tarCreatePrefix, '-cf', rootfsTar, '-C', stage, '.'],
        { encoding: 'utf8', env: tarCreateEnv },
      );
      expect(tarRes.status, tarRes.stderr).toBe(0);
      const tarSha = sha256File(rootfsTar);

      const inspectedManifest = join(root, 'golden-mkfs-seen.txt');
      const fakeMkfs = join(root, 'fake-mkfs-golden');
      writeExecutable(
        fakeMkfs,
        [
          '#!/bin/sh',
          'set -eu',
          'TREE=""',
          'OUT=""',
          'while [ $# -gt 0 ]; do',
          '  if [ "$1" = "-d" ]; then shift; TREE="$1"; else OUT="$1"; fi',
          '  shift',
          'done',
          `find "$TREE" -mindepth 1 | sort | sed "s|^$TREE||" > "${inspectedManifest}"`,
          'printf "golden-ext4-image-bytes\\n" > "$OUT"',
        ].join('\n') + '\n',
      );

      const outImg = join(approved, 'golden-node22.ext4');
      const manifestOut = join(approved, 'golden-node22.manifest.json');
      const result = buildGoldenExt4Image({
        sourceTarPath: rootfsTar,
        expectedSourceSha256: tarSha,
        outputImagePath: outImg,
        manifestOutputPath: manifestOut,
        approvedRoots: [approved],
        vaultDir: vault,
        imageSizeMib: 128,
        mkfsExt4Bin: fakeMkfs,
        tempParentDir: root,
      });

      expect(result.schemaVersion).toBe(GOLDEN_MANIFEST_SCHEMA);
      expect(result.profile).toBe('standard');
      expect(result.outputImagePath).toBe(outImg);
      expect(result.manifestOutputPath).toBe(manifestOut);
      expect(existsSync(outImg)).toBe(true);
      expect(existsSync(manifestOut)).toBe(true);
      expect(result.linkedBusyboxHelpers).toEqual([
        '/usr/sbin/poweroff',
        '/usr/sbin/reboot',
      ]);
      expect(result.verifiedTools.node).toBe('/usr/local/bin/node');
      expect(result.verifiedTools.qwen).toBe('/usr/local/bin/qwen');
      expect(result.verifiedTools.git).toBe('/usr/bin/git');
      expect(result.verifiedTools.python3).toBe('/usr/bin/python3');
      expect(result.verifiedTools.ip).toBe('/usr/sbin/ip');
      expect(result.verifiedTools.poweroff).toBe('/usr/sbin/poweroff');
      expect(result.injectedFiles.map((f) => f.target)).toEqual([
        '/opt/qwen/guest-vsock.py',
        '/opt/qwen/guest-runner.py',
        '/opt/poc/init',
        '/opt/qwen/guest-workload.py',
      ]);

      const seen = readFileSync(inspectedManifest, 'utf8').trim().split('\n');
      expect(seen).toContain('/opt/qwen/guest-workload.py');
      expect(seen).toContain('/opt/poc/init');
      expect(seen).toContain('/work');
      expect(seen).toContain('/usr/sbin/poweroff');
      expect(seen).not.toContain('/etc/machine-id');
      expect(seen).not.toContain('/var/lib/dbus/machine-id');
      expect(seen).not.toContain('/etc/ssh/ssh_host_ed25519_key');
      expect(seen).not.toContain('/var/lib/systemd/random-seed');
      expect(seen).not.toContain('/.dockerenv');
      expect(seen).not.toContain('/run/.containerenv');
      expect(seen).not.toContain('/root/.qwen');
      expect(seen).not.toContain('/home/node/.ssh');
      expect(seen).not.toContain('/tmp/leftover.tmp');

      const writtenManifest = JSON.parse(readFileSync(manifestOut, 'utf8'));
      expect(writtenManifest.imageSha256).toBe(result.imageSha256);

      // Missing required tool fails closed
      const incompleteStage = join(root, 'incomplete-rootfs');
      mkdirSync(join(incompleteStage, 'usr', 'bin'), { recursive: true });
      writeExecutable(
        join(incompleteStage, 'usr', 'bin', 'python3'),
        '#!/bin/sh\n',
      );
      const incompleteTar = join(root, 'incomplete.tar');
      spawnSync(
        'tar',
        [...tarCreatePrefix, '-cf', incompleteTar, '-C', incompleteStage, '.'],
        { env: tarCreateEnv },
      );
      expect(() =>
        buildGoldenExt4Image({
          sourceTarPath: incompleteTar,
          outputImagePath: join(approved, 'should-fail.ext4'),
          approvedRoots: [approved],
          imageSizeMib: 64,
          mkfsExt4Bin: fakeMkfs,
          tempParentDir: root,
        }),
      ).toThrow(/missing required executables:.*node.*qwen/);
      expect(existsSync(join(approved, 'should-fail.ext4'))).toBe(false);

      // Hostile tar entries (.., absolute path, device node, symlink-then-write) fail closed
      function writeSyntheticTar(targetPath, entries) {
        const blocks = [];
        for (const entry of entries) {
          const hdr = Buffer.alloc(512, 0);
          hdr.write(entry.name, 0, 100, 'utf8');
          hdr.write('0000755\0', 100, 8, 'ascii');
          hdr.write('0000000\0', 108, 8, 'ascii');
          hdr.write('0000000\0', 116, 8, 'ascii');
          const data = entry.data ? Buffer.from(entry.data) : Buffer.alloc(0);
          const declaredSize = entry.declaredSize ?? data.length;
          hdr.write(
            `${declaredSize.toString(8).padStart(11, '0')}\0`,
            124,
            12,
            'ascii',
          );
          hdr.write('00000000000\0', 136, 12, 'ascii');
          hdr.fill(0x20, 148, 156);
          hdr[156] = (entry.typeflag ?? '0').charCodeAt(0);
          if (entry.linkname) {
            hdr.write(entry.linkname, 157, 100, 'utf8');
          }
          hdr.write('ustar\0', 257, 6, 'ascii');
          hdr.write('00', 263, 2, 'ascii');
          let sum = 0;
          for (let i = 0; i < 512; i += 1) sum += hdr[i];
          hdr.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
          blocks.push(hdr);
          if (data.length > 0) {
            const pad = Buffer.alloc(Math.ceil(data.length / 512) * 512, 0);
            data.copy(pad);
            blocks.push(pad);
          }
        }
        blocks.push(Buffer.alloc(1024, 0));
        writeFileSync(targetPath, Buffer.concat(blocks));
      }

      const travTar = join(root, 'trav.tar');
      writeSyntheticTar(travTar, [{ name: '../escape.txt', data: 'bad' }]);
      expect(() => validateRootfsTarArchive(travTar)).toThrow(/path traversal/);

      const winTravTar = join(root, 'win-trav.tar');
      writeSyntheticTar(winTravTar, [{ name: 'foo\\..\\bar', data: 'bad' }]);
      expect(() => validateRootfsTarArchive(winTravTar)).toThrow(
        /path traversal/,
      );

      const leadBsTar = join(root, 'lead-bs.tar');
      writeSyntheticTar(leadBsTar, [{ name: '\\etc\\evil', data: 'bad' }]);
      expect(() => validateRootfsTarArchive(leadBsTar)).toThrow(/absolute/);

      const badSymBsTar = join(root, 'bad-sym-bs.tar');
      writeSyntheticTar(badSymBsTar, [
        { name: 'evil', typeflag: '2', linkname: '\\etc\\passwd' },
      ]);
      expect(() => validateRootfsTarArchive(badSymBsTar)).toThrow(
        /invalid symlink target/,
      );

      // F5 (M15): symlink target containing backslash-separated `..` (no leading backslash)
      const badSymTravBsTar = join(root, 'bad-sym-trav-bs.tar');
      writeSyntheticTar(badSymTravBsTar, [
        { name: 'evil2', typeflag: '2', linkname: 'a\\..\\..\\etc\\passwd' },
      ]);
      expect(() => validateRootfsTarArchive(badSymTravBsTar)).toThrow(
        /invalid symlink target/,
      );

      const absTar = join(root, 'abs.tar');
      writeSyntheticTar(absTar, [{ name: '/etc/evil', data: 'bad' }]);
      expect(() => validateRootfsTarArchive(absTar)).toThrow(/absolute/);

      const devTar = join(root, 'dev.tar');
      writeSyntheticTar(devTar, [{ name: 'dev/null', typeflag: '3' }]);
      expect(() => validateRootfsTarArchive(devTar)).toThrow(
        /disallowed special entry/,
      );

      const symWriteTar = join(root, 'symwrite.tar');
      writeSyntheticTar(symWriteTar, [
        { name: 'opt', typeflag: '2', linkname: outside },
        { name: 'opt/pwned', typeflag: '0', data: 'bad' },
      ]);
      expect(() => validateRootfsTarArchive(symWriteTar)).toThrow(
        /traverses symlink ancestor/,
      );

      const symHardlinkTar = join(root, 'symhardlink.tar');
      writeSyntheticTar(symHardlinkTar, [
        { name: 'opt', typeflag: '2', linkname: outside },
        { name: 'alias', typeflag: '1', linkname: 'opt/target' },
      ]);
      expect(() => validateRootfsTarArchive(symHardlinkTar)).toThrow(
        /hardlink target traverses symlink ancestor/,
      );

      const directSymHardlinkTar = join(root, 'direct-symhardlink.tar');
      writeSyntheticTar(directSymHardlinkTar, [
        { name: 'linkleaf', typeflag: '2', linkname: outside },
        { name: 'alias', typeflag: '1', linkname: 'linkleaf' },
      ]);
      expect(() => validateRootfsTarArchive(directSymHardlinkTar)).toThrow(
        /hardlink target traverses symlink ancestor/,
      );

      function makePaxRecord(key, value) {
        const body = ` ${key}=${value}\n`;
        let len = Buffer.byteLength(body, 'utf8') + 1;
        while (Buffer.byteLength(`${len}${body}`, 'utf8') !== len) {
          len = Buffer.byteLength(`${len}${body}`, 'utf8');
        }
        return `${len}${body}`;
      }

      const paxGlobalTar = join(root, 'pax-global.tar');
      writeSyntheticTar(paxGlobalTar, [
        {
          name: 'pax_global_header',
          typeflag: 'g',
          data: makePaxRecord('path', '../evil.txt'),
        },
        { name: 'benign.txt', typeflag: '0', data: 'ok' },
      ]);
      expect(() => validateRootfsTarArchive(paxGlobalTar)).toThrow(
        /PAX global header must not override path/,
      );

      // F1 regression: PAX global `size` shifts GNU tar stride to smuggle a char device
      const paxGlobalSizeTar = join(root, 'pax-global-size.tar');
      writeSyntheticTar(paxGlobalSizeTar, [
        {
          name: 'pax_global_header',
          typeflag: 'g',
          data: makePaxRecord('size', '512'),
        },
        { name: 'a.txt', typeflag: '0', data: '' },
        { name: 'dev/mem', typeflag: '3', data: '' },
      ]);
      expect(() => validateRootfsTarArchive(paxGlobalSizeTar)).toThrow(
        /PAX global header must not override size/,
      );

      // PAX global/per-file xattr & sparse extensions and malformed records fail closed
      const paxXattrTar = join(root, 'pax-xattr.tar');
      writeSyntheticTar(paxXattrTar, [
        {
          name: 'pax_x',
          typeflag: 'x',
          data: makePaxRecord('SCHILY.xattr.security.capability', 'cap_root'),
        },
        { name: 'bin/tool', typeflag: '0', data: 'ok' },
      ]);
      expect(() => validateRootfsTarArchive(paxXattrTar)).toThrow(
        /disallowed key SCHILY\.xattr\.security\.capability/,
      );

      const paxSparseTar = join(root, 'pax-sparse.tar');
      writeSyntheticTar(paxSparseTar, [
        {
          name: 'pax_x',
          typeflag: 'x',
          data: makePaxRecord('GNU.sparse.major', '1'),
        },
        { name: 'bin/tool', typeflag: '0', data: 'ok' },
      ]);
      expect(() => validateRootfsTarArchive(paxSparseTar)).toThrow(
        /disallowed key GNU\.sparse\.major/,
      );

      const paxMalformedTar = join(root, 'pax-malformed.tar');
      writeSyntheticTar(paxMalformedTar, [
        { name: 'pax_x', typeflag: 'x', data: 'not-a-valid-pax-record\n' },
        { name: 'a.txt', typeflag: '0', data: 'ok' },
      ]);
      expect(() => validateRootfsTarArchive(paxMalformedTar)).toThrow(
        /malformed PAX record/,
      );

      const paxBadSizeTar = join(root, 'pax-bad-size.tar');
      writeSyntheticTar(paxBadSizeTar, [
        {
          name: 'pax_x',
          typeflag: 'x',
          data: makePaxRecord('size', 'abc'),
        },
        { name: 'a.txt', typeflag: '0', data: 'ok' },
      ]);
      expect(() => validateRootfsTarArchive(paxBadSizeTar)).toThrow(
        /invalid PAX size override/,
      );

      // Benign PAX global comment (e.g. git archive) and real tar --format=pax/ustar/gnu remain accepted
      const paxBenignTar = join(root, 'pax-benign.tar');
      writeSyntheticTar(paxBenignTar, [
        {
          name: 'pax_global_header',
          typeflag: 'g',
          data: makePaxRecord('comment', 'deadbeef01'),
        },
        { name: 'hello.txt', typeflag: '0', data: 'ok' },
      ]);
      expect(validateRootfsTarArchive(paxBenignTar).entryCount).toBe(1);
      for (const fmt of ['ustar', 'pax', 'gnu']) {
        const fmtTar = join(root, `benign-${fmt}.tar`);
        const fmtRes = spawnSync(
          'tar',
          [
            ...tarCreatePrefix,
            `--format=${fmt}`,
            '-cf',
            fmtTar,
            '-C',
            stage,
            'usr/bin/git',
          ],
          { encoding: 'utf8', env: tarCreateEnv },
        );
        if (fmtRes.status === 0) {
          expect(validateRootfsTarArchive(fmtTar).entryCount).toBeGreaterThan(
            0,
          );
        }
      }

      // B1 regression: dir (5), hardlink (1), symlink (2) with non-zero octal or
      // per-file PAX size must NOT skip 512-byte payload blocks (matching GNU tar)
      for (const [label, entry] of [
        ['dir-size', { name: 'dev/', typeflag: '5', declaredSize: 512 }],
        [
          'hardlink-size',
          {
            name: 'hl',
            typeflag: '1',
            linkname: 'dev/',
            declaredSize: 512,
          },
        ],
        [
          'symlink-size',
          {
            name: 'sl',
            typeflag: '2',
            linkname: 'dev/',
            declaredSize: 512,
          },
        ],
      ]) {
        const b1Tar = join(root, `b1-${label}.tar`);
        writeSyntheticTar(b1Tar, [
          entry,
          { name: 'dev/mem', typeflag: '3', data: '' },
        ]);
        expect(() => validateRootfsTarArchive(b1Tar), label).toThrow(
          /disallowed special entry \(3\): dev\/mem/,
        );
      }

      const paxDirSizeTar = join(root, 'b1-pax-dir-size.tar');
      writeSyntheticTar(paxDirSizeTar, [
        {
          name: 'pax_x',
          typeflag: 'x',
          data: makePaxRecord('size', '512'),
        },
        { name: 'pdir/', typeflag: '5', declaredSize: 0 },
        { name: 'dev/mem', typeflag: '3', data: '' },
      ]);
      expect(() => validateRootfsTarArchive(paxDirSizeTar)).toThrow(
        /disallowed special entry \(3\): dev\/mem/,
      );

      // Benign directory with non-zero declared size still agrees with GNU tar (entryCount=1)
      const benignDirSizeTar = join(root, 'benign-dir-size.tar');
      writeSyntheticTar(benignDirSizeTar, [
        { name: 'bdir/', typeflag: '5', declaredSize: 512 },
      ]);
      expect(validateRootfsTarArchive(benignDirSizeTar).entryCount).toBe(1);

      // Ambiguous trailing-slash REGTYPE '0' with non-zero size fails closed
      const v7DirTar = join(root, 'v7dir-nonzero.tar');
      writeSyntheticTar(v7DirTar, [
        { name: 'v7dir/', typeflag: '0', data: Buffer.alloc(512, 0x41) },
      ]);
      expect(() => validateRootfsTarArchive(v7DirTar)).toThrow(
        /ambiguous trailing-slash regular entry/,
      );

      // Post-extraction defense-in-depth rejects any FIFO/device node in extractTree
      const fifoTree = join(root, 'fifo-tree');
      mkdirSync(fifoTree, { recursive: true });
      const mkfifoRes = spawnSync('mkfifo', [join(fifoTree, 'evil.fifo')]);
      if (mkfifoRes.status === 0) {
        expect(() => assertCleanExtractedRootfsTree(fifoTree)).toThrow(
          /disallowed fifo: evil\.fifo/,
        );
      }

      const sparseTar = join(root, 'sparse.tar');
      writeSyntheticTar(sparseTar, [
        { name: 'weird.bin', typeflag: 'S', data: 'x' },
      ]);
      expect(() => validateRootfsTarArchive(sparseTar)).toThrow(
        /disallowed special entry/,
      );

      const stackedPaxTar = join(root, 'stacked-pax.tar');
      writeSyntheticTar(stackedPaxTar, [
        {
          name: 'pax_x1',
          typeflag: 'x',
          data: makePaxRecord('comment', 'first'),
        },
        {
          name: 'pax_x2',
          typeflag: 'x',
          data: makePaxRecord('comment', 'second'),
        },
        { name: 'a.txt', typeflag: '0', data: 'ok' },
      ]);
      expect(() => validateRootfsTarArchive(stackedPaxTar)).toThrow(
        /stacked metadata header/,
      );

      const badChecksumTar = join(root, 'bad-checksum.tar');
      const badCsumHdr = Buffer.alloc(512, 0);
      badCsumHdr.write('corrupt.bin', 0, 100, 'utf8');
      badCsumHdr.write('0000644\0', 100, 8, 'ascii');
      badCsumHdr.write('00000000000\0', 124, 12, 'ascii');
      badCsumHdr.write('000001\0 ', 148, 8, 'ascii');
      badCsumHdr[156] = '0'.charCodeAt(0);
      writeFileSync(badChecksumTar, badCsumHdr);
      expect(() => validateRootfsTarArchive(badChecksumTar)).toThrow(
        /checksum mismatch/,
      );

      const truncTar = join(root, 'trunc.tar');
      const truncHdr = Buffer.alloc(512, 0);
      truncHdr.write('truncated.bin', 0, 100, 'utf8');
      truncHdr.write('0000644\0', 100, 8, 'ascii');
      truncHdr.write('00000002000\0', 124, 12, 'ascii'); // 1024 bytes declared, 0 present
      truncHdr.fill(0x20, 148, 156);
      truncHdr[156] = '0'.charCodeAt(0);
      let truncSum = 0;
      for (let i = 0; i < 512; i += 1) truncSum += truncHdr[i];
      truncHdr.write(
        `${truncSum.toString(8).padStart(6, '0')}\0 `,
        148,
        8,
        'ascii',
      );
      writeFileSync(truncTar, truncHdr);
      expect(() => validateRootfsTarArchive(truncTar)).toThrow(
        /truncated tar archive entry payload/,
      );

      // Symlink inside rootfs pointing outside extractTree must fail closed during D8 scrub without touching host file
      const escapeHostFile = join(outside, 'precious-host-file');
      writeFileSync(escapeHostFile, 'keep-me');
      const symlinkTree = join(root, 'symlink-tree');
      mkdirSync(join(symlinkTree, 'usr', 'bin'), { recursive: true });
      symlinkSync(outside, join(symlinkTree, 'etc'));
      symlinkSync(escapeHostFile, join(symlinkTree, 'usr', 'bin', 'python3'));
      expect(() => sanitizeGoldenRootfsTree(symlinkTree)).toThrow(
        /symlink ancestor \/etc/,
      );
      expect(readFileSync(escapeHostFile, 'utf8')).toBe('keep-me');
      expect(() =>
        verifyGoldenRootfsTools(symlinkTree, { profile: 'minimal' }),
      ).toThrow(/missing required executables/);

      // CLI build-golden happy path and strict arg validation
      const cliOut = join(approved, 'cli-golden.ext4');
      const cliManifest = join(approved, 'cli-golden.json');
      const cliRes = spawnSync(
        process.execPath,
        [
          IMAGE_CLI,
          'build-golden',
          '--from-tar',
          rootfsTar,
          '--out',
          cliOut,
          '--manifest-out',
          cliManifest,
          '--approved-root',
          approved,
          '--size-mib',
          '128',
          '--mkfs-ext4-bin',
          fakeMkfs,
        ],
        { encoding: 'utf8' },
      );
      expect(cliRes.status, cliRes.stderr).toBe(0);
      const parsedCli = JSON.parse(cliRes.stdout);
      expect(parsedCli.schemaVersion).toBe(GOLDEN_MANIFEST_SCHEMA);
      expect(existsSync(cliOut)).toBe(true);
      expect(existsSync(cliManifest)).toBe(true);

      const badCli = spawnSync(
        process.execPath,
        [
          IMAGE_CLI,
          'build-golden',
          '--from-tar',
          rootfsTar,
          '--from-docker-image',
          'node:22-bookworm',
          '--out',
          join(approved, 'dup.ext4'),
          '--approved-root',
          approved,
        ],
        { encoding: 'utf8' },
      );
      expect(badCli.status).toBe(2);
    },
    20_000,
  );

  it.skipIf(process.platform === 'win32')(
    'validates java, browser, and full golden profiles, scrubs .m2/.java/chromium paths, and enforces missing tool failures',
    () => {
      const root = makeTempDir('vi-profiles-');
      const approved = join(root, 'approved');
      mkdirSync(approved, { mode: 0o700 });

      expect(GOLDEN_PROFILE_NAMES).toEqual(
        expect.arrayContaining([
          'standard',
          'java',
          'browser',
          'full',
          'minimal',
        ]),
      );
      expect(PROFILE_DEFAULT_SIZE_MIB).toMatchObject({
        standard: 3072,
        minimal: 3072,
        java: 4096,
        browser: 4096,
        full: 5120,
      });

      const makeBaseTree = (name) => {
        const tree = join(root, name);
        for (const rel of [
          'usr/local/bin/node',
          'usr/local/bin/qwen',
          'usr/bin/git',
          'usr/bin/python3',
          'sbin/ip',
          'bin/busybox',
        ]) {
          const full = join(tree, rel);
          mkdirSync(join(full, '..'), { recursive: true });
          writeFileSync(full, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
        }
        return tree;
      };

      // java profile requires java, javac, mvn (searchable in /opt/java/openjdk/bin and /opt/maven/bin too)
      const javaTree = makeBaseTree('java-tree');
      expect(() =>
        verifyGoldenRootfsTools(javaTree, { profile: 'java' }),
      ).toThrow(/missing required executables: java, javac, mvn/);
      for (const rel of [
        'opt/java/openjdk/bin/java',
        'opt/java/openjdk/bin/javac',
        'opt/maven/bin/mvn',
      ]) {
        const full = join(javaTree, rel);
        mkdirSync(join(full, '..'), { recursive: true });
        writeFileSync(full, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      }
      const javaTools = verifyGoldenRootfsTools(javaTree, { profile: 'java' });
      expect(javaTools.java).toBe('/opt/java/openjdk/bin/java');
      expect(javaTools.javac).toBe('/opt/java/openjdk/bin/javac');
      expect(javaTools.mvn).toBe('/opt/maven/bin/mvn');

      // browser profile requires chromium|chromium-browser|google-chrome
      const browserTree = makeBaseTree('browser-tree');
      expect(() =>
        verifyGoldenRootfsTools(browserTree, { profile: 'browser' }),
      ).toThrow(/chromium\|chromium-browser\|google-chrome/);
      writeFileSync(
        join(browserTree, 'usr/bin/chromium'),
        '#!/bin/sh\nexit 0\n',
        { mode: 0o755 },
      );
      const browserTools = verifyGoldenRootfsTools(browserTree, {
        profile: 'browser',
      });
      expect(browserTools.chromium).toBe('/usr/bin/chromium');

      // full profile requires both Java toolchain and Chromium
      expect(() =>
        verifyGoldenRootfsTools(javaTree, { profile: 'full' }),
      ).toThrow(/chromium\|chromium-browser\|google-chrome/);
      expect(() =>
        verifyGoldenRootfsTools(browserTree, { profile: 'full' }),
      ).toThrow(/java, javac, mvn/);
      writeFileSync(join(javaTree, 'usr/bin/chromium'), '#!/bin/sh\nexit 0\n', {
        mode: 0o755,
      });
      const fullTools = verifyGoldenRootfsTools(javaTree, { profile: 'full' });
      expect(fullTools.java).toBe('/opt/java/openjdk/bin/java');
      expect(fullTools.mvn).toBe('/opt/maven/bin/mvn');
      expect(fullTools.chromium).toBe('/usr/bin/chromium');

      // R2-9: D8 sanitization removes every credential/cache/global-settings path for Java/Maven & Chromium/Chrome
      const dirtyFiles = [
        'opt/maven/conf/settings.xml',
        'usr/share/maven/conf/settings.xml',
        'root/.m2/settings.xml',
        'home/node/.m2/settings.xml',
        'root/.mavenrc',
        'home/node/.mavenrc',
        'root/.java/prefs',
        'home/node/.java/prefs',
        'root/.keystore',
        'home/node/.keystore',
        'root/.pki/nssdb/cert9.db',
        'home/node/.pki/nssdb/cert9.db',
        'root/.config/chromium/Cookies',
        'home/node/.config/chromium/Cookies',
        'root/.config/google-chrome/Cookies',
        'home/node/.config/google-chrome/Cookies',
        'root/.cache/chromium/Cache',
        'home/node/.cache/chromium/Cache',
        'root/.cache/google-chrome/Cache',
        'home/node/.cache/google-chrome/Cache',
      ];
      for (const dirty of dirtyFiles) {
        const p = join(javaTree, dirty);
        mkdirSync(join(p, '..'), { recursive: true });
        writeFileSync(p, 'secret-residue');
      }

      // End-to-end buildGoldenExt4Image with profile: 'full' (including systemd escaped backslash filename)
      // Verify at fake-mkfs that every single R2-9 credential/cache/global-settings path was scrubbed before mkfs.ext4
      mkdirSync(join(javaTree, 'usr/lib/systemd/system'), { recursive: true });
      writeFileSync(
        join(
          javaTree,
          'usr/lib/systemd/system/system-systemd\\x2dcryptsetup.slice',
        ),
        '[Slice]\n',
      );
      const fullTar = join(root, 'full-rootfs.tar');
      const tarRes = spawnSync(
        'tar',
        [...tarCreatePrefix, '-cf', fullTar, '-C', javaTree, '.'],
        { encoding: 'utf8', env: tarCreateEnv },
      );
      expect(tarRes.status, tarRes.stderr).toBe(0);

      const mkfsLeakLog = join(root, 'mkfs-leaks.txt');
      const fakeMkfs = join(root, 'fake-mkfs.ext4');
      writeExecutable(
        fakeMkfs,
        [
          '#!/bin/sh',
          'set -eu',
          'img=""',
          'tree=""',
          'prev=""',
          'for a in "$@"; do',
          '  if [ "$prev" = "-d" ]; then tree="$a"; fi',
          '  prev="$a"',
          '  img="$a"',
          'done',
          `for rel in ${dirtyFiles.join(' ')}; do`,
          '  if [ -e "$tree/$rel" ] || [ -L "$tree/$rel" ]; then',
          `    echo "$rel" >> ${JSON.stringify(mkfsLeakLog)}`,
          '  fi',
          'done',
          'printf "\\123\\357" | dd of="$img" bs=1 seek=1080 conv=notrunc 2>/dev/null',
        ].join('\n') + '\n',
      );
      const fullOut = join(approved, 'golden-full.ext4');
      const fullManifest = join(approved, 'golden-full.manifest.json');
      const built = buildGoldenExt4Image({
        sourceTarPath: fullTar,
        outputImagePath: fullOut,
        manifestOutputPath: fullManifest,
        approvedRoots: [approved],
        profile: 'full',
        imageSizeMib: 64,
        mkfsExt4Bin: fakeMkfs,
        tempParentDir: root,
      });
      expect(existsSync(mkfsLeakLog)).toBe(false);
      expect(built.sanitizedPaths).toEqual(
        expect.arrayContaining([
          '/opt/maven/conf/settings.xml',
          '/usr/share/maven/conf/settings.xml',
          '/root/.m2',
          '/home/node/.m2',
          '/root/.mavenrc',
          '/home/node/.mavenrc',
          '/root/.java',
          '/home/node/.java',
          '/root/.keystore',
          '/home/node/.keystore',
          '/root/.pki/nssdb',
          '/home/node/.pki/nssdb',
          '/root/.config/chromium',
          '/home/node/.config/chromium',
          '/root/.config/google-chrome',
          '/home/node/.config/google-chrome',
          '/root/.cache/chromium',
          '/home/node/.cache/chromium',
          '/root/.cache/google-chrome',
          '/home/node/.cache/google-chrome',
        ]),
      );
      expect(built.profile).toBe('full');
      expect(built.verifiedTools.java).toBe('/opt/java/openjdk/bin/java');
      expect(built.verifiedTools.mvn).toBe('/opt/maven/bin/mvn');
      expect(built.verifiedTools.chromium).toBe('/usr/bin/chromium');
      expect(JSON.parse(readFileSync(fullManifest, 'utf8')).profile).toBe(
        'full',
      );

      // R2-10: symlinked parent hiding Chromium Cookies under D8 path fails closed before mkfs.ext4
      const symCookieTree = makeBaseTree('sym-cookie-tree');
      writeFileSync(
        join(symCookieTree, 'usr/bin/chromium'),
        '#!/bin/sh\nexit 0\n',
        { mode: 0o755 },
      );
      mkdirSync(join(symCookieTree, 'var/lib/browser-config/chromium'), {
        recursive: true,
      });
      writeFileSync(
        join(symCookieTree, 'var/lib/browser-config/chromium/Cookies'),
        'session-cookie-secret',
      );
      mkdirSync(join(symCookieTree, 'home/node'), { recursive: true });
      symlinkSync(
        '../../var/lib/browser-config',
        join(symCookieTree, 'home/node/.config'),
      );
      const symCookieTar = join(root, 'sym-cookie.tar');
      const symTarRes = spawnSync(
        'tar',
        [...tarCreatePrefix, '-cf', symCookieTar, '-C', symCookieTree, '.'],
        { encoding: 'utf8', env: tarCreateEnv },
      );
      expect(symTarRes.status, symTarRes.stderr).toBe(0);
      const symCookieOut = join(approved, 'sym-cookie-refused.ext4');
      expect(() =>
        buildGoldenExt4Image({
          sourceTarPath: symCookieTar,
          outputImagePath: symCookieOut,
          approvedRoots: [approved],
          profile: 'browser',
          imageSizeMib: 64,
          mkfsExt4Bin: fakeMkfs,
          tempParentDir: root,
        }),
      ).toThrow(/symlink ancestor \/home\/node\/\.config/);
      expect(existsSync(symCookieOut)).toBe(false);

      // R3-1: D8 leaf symlink (home/node/.config/chromium -> ../../var/lib/browser-config/chromium) must fail closed before mkfs.ext4
      const leafSymTree = makeBaseTree('leaf-sym-tree');
      writeFileSync(
        join(leafSymTree, 'usr/bin/chromium'),
        '#!/bin/sh\nexit 0\n',
        { mode: 0o755 },
      );
      mkdirSync(join(leafSymTree, 'var/lib/browser-config/chromium'), {
        recursive: true,
      });
      writeFileSync(
        join(leafSymTree, 'var/lib/browser-config/chromium/Cookies'),
        'leaf-cookie-secret',
      );
      mkdirSync(join(leafSymTree, 'home/node/.config'), { recursive: true });
      symlinkSync(
        '../../../var/lib/browser-config/chromium',
        join(leafSymTree, 'home/node/.config/chromium'),
      );
      const leafSymTar = join(root, 'leaf-sym.tar');
      expect(
        spawnSync(
          'tar',
          [...tarCreatePrefix, '-cf', leafSymTar, '-C', leafSymTree, '.'],
          { encoding: 'utf8', env: tarCreateEnv },
        ).status,
      ).toBe(0);
      const leafSymOut = join(approved, 'leaf-sym-refused.ext4');
      expect(() =>
        buildGoldenExt4Image({
          sourceTarPath: leafSymTar,
          outputImagePath: leafSymOut,
          approvedRoots: [approved],
          profile: 'browser',
          imageSizeMib: 64,
          mkfsExt4Bin: fakeMkfs,
          tempParentDir: root,
        }),
      ).toThrow(
        /D8 sanitization refused symlink \/home\/node\/\.config\/chromium/,
      );
      expect(existsSync(leafSymOut)).toBe(false);

      // R3-1: ssh_host_* leaf symlink also fails closed
      const sshSymTree = makeBaseTree('ssh-sym-tree');
      mkdirSync(join(sshSymTree, 'etc/ssh'), { recursive: true });
      mkdirSync(join(sshSymTree, 'var/lib/stash'), { recursive: true });
      writeFileSync(join(sshSymTree, 'var/lib/stash/host-key'), 'privkey');
      symlinkSync(
        '../../var/lib/stash/host-key',
        join(sshSymTree, 'etc/ssh/ssh_host_ed25519_key'),
      );
      expect(() => sanitizeGoldenRootfsTree(sshSymTree)).toThrow(
        /D8 sanitization refused symlink \/etc\/ssh\/ssh_host_ed25519_key/,
      );

      // R3-1: hardlink alias of a D8 path (both directions) fails closed during archive validation and post-extraction D8 scrub
      const hlTree = makeBaseTree('hl-d8-tree');
      writeFileSync(join(hlTree, 'usr/bin/chromium'), '#!/bin/sh\nexit 0\n', {
        mode: 0o755,
      });
      mkdirSync(join(hlTree, 'home/node/.config/chromium'), {
        recursive: true,
      });
      mkdirSync(join(hlTree, 'var/lib/stash'), { recursive: true });
      writeFileSync(
        join(hlTree, 'home/node/.config/chromium/Cookies'),
        'hardlink-cookie-secret',
      );
      linkSync(
        join(hlTree, 'home/node/.config/chromium/Cookies'),
        join(hlTree, 'var/lib/stash/cookies-alias'),
      );
      const hlTar = join(root, 'hl-d8.tar');
      expect(
        spawnSync(
          'tar',
          [...tarCreatePrefix, '-cf', hlTar, '-C', hlTree, '.'],
          { encoding: 'utf8', env: tarCreateEnv },
        ).status,
      ).toBe(0);
      const hlOut = join(approved, 'hl-d8-refused.ext4');
      expect(() =>
        buildGoldenExt4Image({
          sourceTarPath: hlTar,
          outputImagePath: hlOut,
          approvedRoots: [approved],
          profile: 'browser',
          imageSizeMib: 64,
          mkfsExt4Bin: fakeMkfs,
          tempParentDir: root,
        }),
      ).toThrow(/hardlink aliasing D8 scrub path/);
      expect(existsSync(hlOut)).toBe(false);
      // Direct sanitizeGoldenRootfsTree also catches hardlink aliases on disk
      expect(() => sanitizeGoldenRootfsTree(hlTree)).toThrow(
        /D8 sanitization refused hardlink alias \/home\/node\/\.config\/chromium\/Cookies/,
      );

      // R1-10: prototype-key profile names must fail closed
      expect(() =>
        verifyGoldenRootfsTools(javaTree, { profile: 'toString' }),
      ).toThrow(/unknown golden rootfs profile/);
      expect(() =>
        buildGoldenExt4Image({
          sourceTarPath: fullTar,
          outputImagePath: join(approved, 'proto.ext4'),
          approvedRoots: [approved],
          profile: 'constructor',
          mkfsExt4Bin: fakeMkfs,
          tempParentDir: root,
        }),
      ).toThrow(/unknown golden rootfs profile/);

      // R1-19 & M15: omitted imageSizeMib applies per-profile default size (4096 MiB for java)
      const javaDefaultOut = join(approved, 'golden-java-default-size.ext4');
      const builtJavaDefault = buildGoldenExt4Image({
        sourceTarPath: fullTar,
        outputImagePath: javaDefaultOut,
        approvedRoots: [approved],
        profile: 'java',
        mkfsExt4Bin: fakeMkfs,
        tempParentDir: root,
      });
      expect(builtJavaDefault.imageBytes).toBe(4096 * 1024 * 1024);
    },
    45_000,
  );

  it('pins multi-target Dockerfile stage order, pinned JDK SHA-256, and sdk-java.yml Maven SHA-512', () => {
    const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
    const dockerfile = readFileSync(
      join(repoRoot, 'scripts', 'verify-pr-vm-rootfs.Dockerfile'),
      'utf8',
    );
    const sdkJavaYml = readFileSync(
      join(repoRoot, '.github', 'workflows', 'sdk-java.yml'),
      'utf8',
    );

    const stages = [];
    for (const m of dockerfile.matchAll(/^FROM\s+(\S+)\s+AS\s+(\w+)\s*$/gm)) {
      stages.push({ from: m[1], name: m[2] });
    }
    expect(stages.map((s) => s.name)).toEqual([
      'base',
      'java',
      'browser',
      'full',
      'standard',
    ]);
    expect(stages.at(-1).name).toBe('standard');
    expect(stages.find((s) => s.name === 'full')?.from).toBe('java');

    const ymlMavenVersion = sdkJavaYml.match(
      /MAVEN_VERSION:\s*['"]?([0-9]+\.[0-9]+\.[0-9]+)['"]?/,
    )?.[1];
    const dockerMavenVersion = dockerfile.match(
      /^ARG\s+MAVEN_VERSION=([0-9]+\.[0-9]+\.[0-9]+)$/m,
    )?.[1];
    expect(ymlMavenVersion).toMatch(/^[0-9]+\.[0-9]+\.[0-9]+$/);
    expect(dockerMavenVersion).toBe(ymlMavenVersion);

    const ymlMavenSha = sdkJavaYml.match(
      /MAVEN_SHA512:\s*['"]?([0-9a-f]{128})['"]?/,
    )?.[1];
    const dockerMavenSha = dockerfile.match(
      /^ARG\s+MAVEN_SHA512=([0-9a-f]{128})$/m,
    )?.[1];
    expect(ymlMavenSha).toMatch(/^[0-9a-f]{128}$/);
    expect(dockerMavenSha).toBe(ymlMavenSha);
    expect(dockerfile).toMatch(/\$\{MAVEN_SHA512:\?/);

    // R2-19: verify JDK_RELEASE_TAG and JDK_VERSION_TAG stay synchronized across coordinated upgrades
    const jdkReleaseTag = dockerfile.match(
      /^ARG\s+JDK_RELEASE_TAG=(\S+)$/m,
    )?.[1];
    const jdkVersionTag = dockerfile.match(
      /^ARG\s+JDK_VERSION_TAG=(\S+)$/m,
    )?.[1];
    expect(jdkReleaseTag).toMatch(/^jdk-/);
    expect(jdkVersionTag).toMatch(/^\d+\.\d+\.\d+(?:\.\d+)?_\d+$/);
    const normalizedRelease = decodeURIComponent(jdkReleaseTag).replace(
      /^jdk-/,
      '',
    );
    const normalizedVersion = jdkVersionTag.replace(/_(\d+)$/, '+$1');
    expect(normalizedRelease).toBe(normalizedVersion);

    const jdkShaX64 = dockerfile.match(
      /^ARG\s+JDK_SHA256_X64=([0-9a-f]{64})$/m,
    )?.[1];
    const jdkShaArm64 = dockerfile.match(
      /^ARG\s+JDK_SHA256_AARCH64=([0-9a-f]{64})$/m,
    )?.[1];
    expect(jdkShaX64).toMatch(/^[0-9a-f]{64}$/);
    expect(jdkShaArm64).toMatch(/^[0-9a-f]{64}$/);
    expect(dockerfile).not.toContain('latest/21/ga');
    expect(dockerfile).toMatch(/\$\{JDK_SHA256:\?/);
    expect(dockerfile).toContain('sha256sum -c -');
    expect(dockerfile).toContain('sha512sum -c -');

    // R4-2: build-time Playwright smoke check must fail closed (test -n) in both browser and full stages
    const browserStage =
      dockerfile
        .split(/^FROM\s+base\s+AS\s+browser$/m)[1]
        ?.split(/^FROM\s+/m)[0] ?? '';
    const fullStage =
      dockerfile
        .split(/^FROM\s+java\s+AS\s+full$/m)[1]
        ?.split(/^FROM\s+/m)[0] ?? '';
    for (const stageBody of [browserStage, fullStage]) {
      expect(stageBody).toContain(
        'find /opt/ms-playwright -type f -name headless_shell | head -n 1',
      );
      expect(stageBody).toContain('test -n "${PW_HSHELL}"');
      expect(stageBody).not.toMatch(/if\s+\[\s+-n\s+"\$\{PW_HSHELL\}"/);
    }
  });
});
