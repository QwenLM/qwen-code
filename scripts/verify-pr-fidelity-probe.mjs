#!/usr/bin/env node

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Independently measures five-axis filesystem fidelity between a source corpus
 * directory and a repacked/derived target directory, producing a verifiable
 * `fidelity-probe.json` record consumed by `verify-pr-check.mjs`.
 *
 * Usage:
 *   node scripts/verify-pr-fidelity-probe.mjs \
 *     --source <dir> --target <dir> --head <40-hex> --out <fidelity-probe.json>
 */

import { spawnSync } from 'node:child_process';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { isEntryPoint } from './lib/entry-point.js';

export const FIDELITY_PROBE_SCHEMA = 'verify-pr-fidelity-probe-v1';

function withinDir(parent, child) {
  if (child === parent) return true;
  const prefix = parent.endsWith(sep) ? parent : `${parent}${sep}`;
  return child.startsWith(prefix);
}

function classifyStatType(st) {
  if (st.isFile()) return 'regular';
  if (st.isDirectory()) return 'directory';
  if (st.isSymbolicLink()) return 'symlink';
  if (st.isFIFO()) return 'fifo';
  if (st.isCharacterDevice()) return 'chardev';
  if (st.isBlockDevice()) return 'blockdev';
  if (st.isSocket()) return 'socket';
  return 'other';
}

export function hashRegularFileNoFollow(filePath) {
  const flags =
    fsConstants.O_RDONLY |
    (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0) |
    (typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0);
  const fd = openSync(filePath, flags);
  try {
    if (!fstatSync(fd).isFile()) {
      throw new Error(`refusing to hash non-regular file: ${filePath}`);
    }
    const hash = createHash('sha256');
    const buf = Buffer.allocUnsafe(65536);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hash.update(buf.subarray(0, n));
    }
    return hash.digest('hex');
  } finally {
    closeSync(fd);
  }
}

const PYTHON_READ_XATTRS_SCRIPT = [
  'import base64, errno, json, os, stat, sys',
  'req = json.load(sys.stdin)',
  'root = req["root"]',
  'if not hasattr(os, "listxattr") or not hasattr(os, "getxattr"):',
  '  print(json.dumps({"supported": False, "byRel": {}}))',
  '  sys.exit(0)',
  'supported = True',
  'by_rel = {}',
  'for rel in req["rels"]:',
  '  full = os.path.join(root, rel)',
  '  try:',
  '    st = os.lstat(full)',
  '    names = os.listxattr(full, follow_symlinks=False)',
  '  except OSError as e:',
  '    if e.errno in (errno.ENOTSUP, errno.EOPNOTSUPP, errno.ENOSYS):',
  '      try:',
  '        mode = os.lstat(full).st_mode',
  '        if stat.S_ISREG(mode) or stat.S_ISDIR(mode):',
  '          supported = False',
  '          break',
  '      except OSError:',
  '        pass',
  '    by_rel[rel] = {}',
  '    continue',
  '  attrs = {}',
  '  for name in sorted(names):',
  '    try:',
  '      val = os.getxattr(full, name, follow_symlinks=False)',
  '      attrs[name] = base64.b64encode(val).decode("ascii")',
  '    except OSError:',
  '      pass',
  '  by_rel[rel] = attrs',
  'print(json.dumps({"supported": supported, "byRel": by_rel}))',
].join('\n');

function readTreeXattrs(rootDir, entries) {
  const rels = [...entries.keys()].sort();
  if (process.platform !== 'linux') {
    return {
      supported: false,
      unsupportedPlatform: process.platform,
      byRel: {},
    };
  }
  if (rels.length === 0) {
    return { supported: true, unsupportedPlatform: null, byRel: {} };
  }
  for (const py of ['python3', 'python']) {
    const res = spawnSync(py, ['-c', PYTHON_READ_XATTRS_SCRIPT], {
      input: JSON.stringify({ root: rootDir, rels }),
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    });
    if (res.error || res.status !== 0) continue;
    try {
      const parsed = JSON.parse(res.stdout);
      if (
        parsed &&
        typeof parsed.supported === 'boolean' &&
        parsed.byRel &&
        typeof parsed.byRel === 'object'
      ) {
        return { ...parsed, unsupportedPlatform: null };
      }
    } catch {
      // Fall through to unsupported.
    }
  }
  return { supported: false, unsupportedPlatform: null, byRel: {} };
}

function probeFifoCapability() {
  let probeDir = null;
  try {
    probeDir = mkdtempSync(join(tmpdir(), 'verify-fifo-cap-'));
    const res = spawnSync('mkfifo', [join(probeDir, 'cap.fifo')], {
      stdio: 'ignore',
    });
    return !res.error && res.status === 0;
  } catch {
    return false;
  } finally {
    if (probeDir !== null) {
      try {
        rmSync(probeDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of capability probe directory.
      }
    }
  }
}

function isDanglingSymlink(fullPath) {
  try {
    statSync(fullPath);
    return false;
  } catch {
    return true;
  }
}

function walkTree(rootDir) {
  const entries = new Map();
  const visit = (dirPath) => {
    const names = readdirSync(dirPath).sort();
    for (const name of names) {
      const full = join(dirPath, name);
      const rel = relative(rootDir, full).split(sep).join('/');
      const st = lstatSync(full);
      const type = classifyStatType(st);
      const rec = {
        rel,
        type,
        mode: st.mode & 0o7777,
        uid: st.uid,
        gid: st.gid,
        mtimeSec: Math.floor(st.mtimeMs / 1000),
        rdev: Number(st.rdev ?? 0),
        size: Number(st.size),
        blocks: typeof st.blocks === 'number' ? Number(st.blocks) : null,
        blksize: typeof st.blksize === 'number' ? Number(st.blksize) : 4096,
        dev: String(st.dev),
        ino: String(st.ino),
        nlink: Number(st.nlink),
        linkTarget: type === 'symlink' ? readlinkSync(full) : null,
        dangling: type === 'symlink' ? isDanglingSymlink(full) : false,
        sha256: type === 'regular' ? hashRegularFileNoFollow(full) : null,
      };
      entries.set(rel, rec);
      if (type === 'directory') {
        visit(full);
      }
    }
  };
  visit(rootDir);
  return entries;
}

function hardlinkGroups(entries) {
  const byInode = new Map();
  for (const rec of entries.values()) {
    if (rec.type !== 'regular' || rec.nlink < 2) continue;
    const key = `${rec.dev}:${rec.ino}`;
    const list = byInode.get(key) ?? [];
    list.push(rec.rel);
    byInode.set(key, list);
  }
  const groups = [];
  for (const paths of byInode.values()) {
    if (paths.length >= 2) {
      groups.push(paths.sort());
    }
  }
  groups.sort((a, b) => a[0].localeCompare(b[0]));
  return groups;
}

function contentManifestDigest(entries) {
  const hash = createHash('sha256');
  const sorted = [...entries.values()]
    .filter((rec) => rec.type === 'regular')
    .sort((a, b) => a.rel.localeCompare(b.rel));
  for (const rec of sorted) {
    hash.update(`${rec.rel}\0${rec.size}\0${rec.sha256}\n`, 'utf8');
  }
  return hash.digest('hex');
}

export function measureFidelityTrees({ sourceDir, targetDir, headRefOid }) {
  if (typeof sourceDir !== 'string' || sourceDir.trim() === '') {
    throw new Error('sourceDir must be a non-empty directory path');
  }
  if (typeof targetDir !== 'string' || targetDir.trim() === '') {
    throw new Error('targetDir must be a non-empty directory path');
  }
  if (
    typeof headRefOid !== 'string' ||
    !/^[0-9a-f]{7,40}$/i.test(headRefOid.trim())
  ) {
    throw new Error('headRefOid must be a 7-40 hex commit OID');
  }

  const sourceStat = lstatSync(sourceDir);
  if (!sourceStat.isDirectory()) {
    throw new Error(`sourceDir is not a directory: ${sourceDir}`);
  }
  const targetStat = lstatSync(targetDir);
  if (!targetStat.isDirectory()) {
    throw new Error(`targetDir is not a directory: ${targetDir}`);
  }

  const sourceRealpath = realpathSync(sourceDir);
  const targetRealpath = realpathSync(targetDir);
  if (
    sourceRealpath === targetRealpath ||
    withinDir(sourceRealpath, targetRealpath) ||
    withinDir(targetRealpath, sourceRealpath)
  ) {
    throw new Error(
      'source and target must be distinct non-overlapping directories; validating an extract directory against itself cannot measure repack fidelity',
    );
  }

  const srcEntries = walkTree(sourceRealpath);
  const dstEntries = walkTree(targetRealpath);
  // A hardlinked (`cp -al`) or bind-mounted target shares inodes with the
  // source, so every axis would compare the source against itself and certify
  // a transform that produced nothing. Realpath overlap cannot see this.
  const srcRoot = lstatSync(sourceRealpath);
  const dstRoot = lstatSync(targetRealpath);
  const aliased =
    srcRoot.dev === dstRoot.dev && srcRoot.ino === dstRoot.ino
      ? 'the two roots'
      : (() => {
          const srcInodes = new Set(
            [...srcEntries.values()].map((r) => `${r.dev}:${r.ino}`),
          );
          for (const rec of dstEntries.values()) {
            if (srcInodes.has(`${rec.dev}:${rec.ino}`)) return rec.rel;
          }
          return null;
        })();
  if (aliased !== null) {
    throw new Error(
      `source and target share inode (${aliased}); an aliased target cannot measure repack fidelity — a hardlinked or bind-mounted copy measures the source against itself`,
    );
  }
  const srcXattrs = readTreeXattrs(sourceRealpath, srcEntries);
  const dstXattrs = readTreeXattrs(targetRealpath, dstEntries);
  const fifoSupported = probeFifoCapability();
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const normalizedHead = headRefOid.trim().toLowerCase();

  let totalRegularBytes = 0;
  let regularCount = 0;
  for (const rec of srcEntries.values()) {
    if (rec.type === 'regular') {
      totalRegularBytes += rec.size;
      regularCount += 1;
    }
  }
  const axisLogicalBytes = Math.max(1, totalRegularBytes);

  // 1. file-type axis (requires symlink, dangling-symlink, and FIFO when mkfifo is supported)
  const fileTypeMismatches = [];
  const nonRegularTypesObserved = new Set();
  const allPaths = new Set([...srcEntries.keys(), ...dstEntries.keys()]);
  for (const rel of [...allPaths].sort()) {
    const s = srcEntries.get(rel);
    const d = dstEntries.get(rel);
    if (s && s.type !== 'regular' && s.type !== 'directory') {
      if (s.type === 'symlink') {
        nonRegularTypesObserved.add(
          s.dangling ? 'dangling-symlink' : 'symlink',
        );
      } else {
        nonRegularTypesObserved.add(s.type);
      }
    }
    if (!s || !d) {
      fileTypeMismatches.push(!d ? `missing:${rel}` : `unexpected:${rel}`);
      continue;
    }
    if (s.type !== d.type) {
      fileTypeMismatches.push(`type:${rel}:${s.type}->${d.type}`);
      continue;
    }
    if (s.type === 'symlink') {
      if (s.linkTarget !== d.linkTarget) {
        fileTypeMismatches.push(
          `symlink-target:${rel}:${s.linkTarget}->${d.linkTarget}`,
        );
      } else if (s.dangling !== d.dangling) {
        fileTypeMismatches.push(
          `symlink-dangling:${rel}:${s.dangling}->${d.dangling}`,
        );
      }
    }
  }
  const nonRegularTypesList = [...nonRegularTypesObserved].sort();
  const missingRequiredTypes = [];
  if (!nonRegularTypesObserved.has('symlink')) {
    missingRequiredTypes.push('symlink');
  }
  if (!nonRegularTypesObserved.has('dangling-symlink')) {
    missingRequiredTypes.push('dangling-symlink');
  }
  if (fifoSupported && !nonRegularTypesObserved.has('fifo')) {
    missingRequiredTypes.push('fifo');
  }
  const fileTypeAxis = {
    passed:
      fileTypeMismatches.length === 0 &&
      nonRegularTypesList.length >= 1 &&
      missingRequiredTypes.length === 0,
    logicalBytes: axisLogicalBytes,
    entriesChecked: allPaths.size,
    fifoSupported,
    nonRegularTypesObserved: nonRegularTypesList,
    missingRequiredTypes,
    mismatches: fileTypeMismatches.length,
    mismatchDetails: fileTypeMismatches.slice(0, 20),
  };

  // 2. inode-topology axis (bidirectional hardlink equivalence classes)
  const srcGroups = hardlinkGroups(srcEntries);
  const dstGroups = hardlinkGroups(dstEntries);
  const srcGroupSet = new Set(srcGroups.map((g) => g.join('\0')));
  const dstGroupSet = new Set(dstGroups.map((g) => g.join('\0')));
  let preservedGroups = 0;
  let unexpectedGroups = 0;
  const topologyMismatches = [];
  for (const grp of srcGroups) {
    if (dstGroupSet.has(grp.join('\0'))) {
      preservedGroups += 1;
    } else {
      topologyMismatches.push(`hardlink-split:${grp.join(',')}`);
    }
  }
  for (const grp of dstGroups) {
    if (!srcGroupSet.has(grp.join('\0'))) {
      unexpectedGroups += 1;
      topologyMismatches.push(`hardlink-merged:${grp.join(',')}`);
    }
  }
  const inodeTopologyAxis = {
    passed:
      srcGroups.length >= 1 &&
      preservedGroups === srcGroups.length &&
      unexpectedGroups === 0 &&
      topologyMismatches.length === 0,
    logicalBytes: axisLogicalBytes,
    hardlinkGroupsExpected: srcGroups.length,
    hardlinkGroupsPreserved: preservedGroups,
    hardlinkGroupsUnexpected: unexpectedGroups,
    mismatches: topologyMismatches.length,
    mismatchDetails: topologyMismatches.slice(0, 20),
  };

  // 3. metadata axis (mode/uid/gid/mtime/rdev + extended attributes)
  const xattrsUnsupportedPlatform =
    srcXattrs.unsupportedPlatform ?? dstXattrs.unsupportedPlatform ?? null;
  const xattrsSupported = srcXattrs.supported && dstXattrs.supported;
  let xattrsObservedCount = 0;
  let ownershipVariationObserved = false;
  const gid = typeof process.getgid === 'function' ? process.getgid() : null;
  const metadataMismatches = [];
  if (xattrsUnsupportedPlatform !== null) {
    metadataMismatches.push(
      `xattrs-unsupported-platform:${xattrsUnsupportedPlatform} (extended-attribute probing requires Linux)`,
    );
  }
  for (const [rel, s] of srcEntries) {
    if ((uid !== null && s.uid !== uid) || (gid !== null && s.gid !== gid)) {
      ownershipVariationObserved = true;
    }
    const d = dstEntries.get(rel);
    if (!d) {
      metadataMismatches.push(`missing:${rel}`);
      continue;
    }
    if (s.type !== 'symlink' && s.mode !== d.mode) {
      metadataMismatches.push(
        `mode:${rel}:${s.mode.toString(8)}->${d.mode.toString(8)}`,
      );
    }
    if (s.uid !== d.uid || s.gid !== d.gid) {
      metadataMismatches.push(
        `owner:${rel}:${s.uid}:${s.gid}->${d.uid}:${d.gid}`,
      );
    }
    if (s.mtimeSec !== d.mtimeSec) {
      metadataMismatches.push(`mtime:${rel}:${s.mtimeSec}->${d.mtimeSec}`);
    }
    if ((s.type === 'chardev' || s.type === 'blockdev') && s.rdev !== d.rdev) {
      metadataMismatches.push(`rdev:${rel}:${s.rdev}->${d.rdev}`);
    }
    if (xattrsSupported) {
      const sAttrs = srcXattrs.byRel[rel] ?? {};
      const dAttrs = dstXattrs.byRel[rel] ?? {};
      const attrKeys = new Set([
        ...Object.keys(sAttrs),
        ...Object.keys(dAttrs),
      ]);
      for (const key of [...attrKeys].sort()) {
        if (Object.prototype.hasOwnProperty.call(sAttrs, key)) {
          xattrsObservedCount += 1;
        }
        if (sAttrs[key] !== dAttrs[key]) {
          metadataMismatches.push(`xattr:${rel}:${key}`);
        }
      }
    }
  }
  const metadataAxis = {
    passed:
      metadataMismatches.length === 0 &&
      srcEntries.size > 0 &&
      xattrsSupported &&
      xattrsObservedCount >= 1,
    logicalBytes: axisLogicalBytes,
    entriesChecked: srcEntries.size,
    mtimeChecked: true,
    ownershipVariationObserved,
    xattrsSupported,
    ...(xattrsUnsupportedPlatform !== null
      ? { xattrsUnsupportedPlatform }
      : {}),
    xattrsObservedCount,
    mismatches: metadataMismatches.length,
    mismatchDetails: metadataMismatches.slice(0, 20),
  };

  // 4. content axis (SHA-256 over all regular files)
  const contentMismatches = [];
  const sha256Before = contentManifestDigest(srcEntries);
  const sha256After = contentManifestDigest(dstEntries);
  for (const [rel, s] of srcEntries) {
    if (s.type !== 'regular') continue;
    const d = dstEntries.get(rel);
    if (!d || d.type !== 'regular' || s.sha256 !== d.sha256) {
      contentMismatches.push(`content:${rel}`);
    }
  }
  const contentAxis = {
    passed:
      regularCount >= 1 &&
      totalRegularBytes > 0 &&
      sha256Before === sha256After &&
      contentMismatches.length === 0,
    logicalBytes: totalRegularBytes,
    filesChecked: regularCount,
    sha256Before,
    sha256After,
    mismatches: contentMismatches.length,
    mismatchDetails: contentMismatches.slice(0, 20),
  };

  // 5. sparse-layout axis (includes fully sparse st_blocks === 0, st_size > 0;
  // rejects partial materialization such as turning a 2 MiB hole into 2093056 B
  // allocated while leaving a single trailing 4 KiB block sparse — R17-12)
  let sparseFilesChecked = 0;
  let sparseLogicalBytes = 0;
  let sparseAllocatedBytes = 0;
  const sparseMismatches = [];
  for (const [rel, s] of srcEntries) {
    if (s.type !== 'regular' || s.size <= 0 || s.blocks === null) continue;
    const srcAlloc = s.blocks * 512;
    if (srcAlloc >= 0 && srcAlloc < s.size) {
      sparseFilesChecked += 1;
      sparseLogicalBytes += s.size;
      const d = dstEntries.get(rel);
      if (!d || d.type !== 'regular' || d.blocks === null) {
        sparseMismatches.push(`missing-sparse:${rel}`);
        continue;
      }
      const dstAlloc = d.blocks * 512;
      sparseAllocatedBytes += dstAlloc;
      const blkTolerance = Math.max(s.blksize || 4096, d.blksize || 4096, 4096);
      const maxAllowedAlloc =
        srcAlloc === 0 ? 0 : Math.min(d.size - 1, srcAlloc + blkTolerance);
      if (
        d.size !== s.size ||
        dstAlloc < 0 ||
        dstAlloc >= d.size ||
        dstAlloc > maxAllowedAlloc
      ) {
        sparseMismatches.push(
          `materialized:${rel}:${srcAlloc}->${dstAlloc}/${d.size}`,
        );
      }
    }
  }
  const sparseLayoutAxis = {
    passed:
      sparseFilesChecked >= 1 &&
      sparseMismatches.length === 0 &&
      sparseAllocatedBytes >= 0 &&
      sparseAllocatedBytes < sparseLogicalBytes,
    logicalBytes: sparseLogicalBytes,
    allocatedBytes: sparseAllocatedBytes,
    sparseFilesChecked,
    mismatches: sparseMismatches.length,
    mismatchDetails: sparseMismatches.slice(0, 20),
  };

  const payload = {
    schema: FIDELITY_PROBE_SCHEMA,
    headRefOid: normalizedHead,
    uid,
    sourceRealpath,
    targetRealpath,
    axes: {
      'file-type': fileTypeAxis,
      'inode-topology': inodeTopologyAxis,
      metadata: metadataAxis,
      content: contentAxis,
      'sparse-layout': sparseLayoutAxis,
    },
  };
  const manifestSha256 = createHash('sha256')
    .update(JSON.stringify(payload), 'utf8')
    .digest('hex');
  return { ...payload, manifestSha256 };
}

export function buildAssertionsTransformRecord(probe) {
  return {
    sourcePath: probe.sourceRealpath,
    targetPath: probe.targetRealpath,
  };
}

export function buildAssertionsFidelityAxes(probe) {
  const axes = [];
  for (const name of [
    'file-type',
    'inode-topology',
    'metadata',
    'content',
    'sparse-layout',
  ]) {
    const a = probe.axes[name];
    if (name === 'sparse-layout') {
      axes.push({
        axis: name,
        measured: a.passed,
        measuredAt: probe.headRefOid,
        logicalBytes: a.logicalBytes,
        sparse: a.passed,
        sparseBytes: a.allocatedBytes,
      });
    } else {
      axes.push({
        axis: name,
        measured: a.passed,
        measuredAt: probe.headRefOid,
        logicalBytes: a.logicalBytes,
      });
    }
  }
  return axes;
}

function main(argv) {
  let sourceDir = null;
  let targetDir = null;
  let headRefOid = null;
  let outPath = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--source') {
      sourceDir = argv[(i += 1)] ?? null;
    } else if (arg === '--target') {
      targetDir = argv[(i += 1)] ?? null;
    } else if (arg === '--head') {
      headRefOid = argv[(i += 1)] ?? null;
    } else if (arg === '--out') {
      outPath = argv[(i += 1)] ?? null;
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        'Usage: node scripts/verify-pr-fidelity-probe.mjs --source <dir> --target <dir> --head <sha> --out <fidelity-probe.json>\n',
      );
      return 0;
    } else {
      process.stderr.write(`verify-pr fidelity-probe: unknown option ${arg}\n`);
      return 2;
    }
  }
  if (!sourceDir || !targetDir || !headRefOid || !outPath) {
    process.stderr.write(
      'verify-pr fidelity-probe: --source, --target, --head, and --out are all required\n',
    );
    return 2;
  }
  try {
    const resolvedOut = resolve(outPath);
    try {
      const outStat = lstatSync(resolvedOut);
      if (!outStat.isFile() || outStat.nlink !== 1) {
        throw new Error(
          `refusing to write fidelity probe to non-regular, symlink, FIFO, or hardlinked path: ${outPath}`,
        );
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    const probe = measureFidelityTrees({
      sourceDir: resolve(sourceDir),
      targetDir: resolve(targetDir),
      headRefOid,
    });
    const bytes = `${JSON.stringify(probe, null, 2)}\n`;
    const tmpOut = join(
      dirname(resolvedOut),
      `.fidelity-probe-${process.pid}-${randomBytes(6).toString('hex')}.tmp`,
    );
    const openFlags =
      fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_EXCL |
      (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
    const fd = openSync(tmpOut, openFlags, 0o600);
    try {
      const buf = Buffer.from(bytes, 'utf8');
      let offset = 0;
      while (offset < buf.length) {
        offset += writeSync(fd, buf, offset, buf.length - offset);
      }
    } catch (writeErr) {
      closeSync(fd);
      try {
        unlinkSync(tmpOut);
      } catch {
        // ignore cleanup failure
      }
      throw writeErr;
    }
    closeSync(fd);
    try {
      renameSync(tmpOut, resolvedOut);
    } catch (renameErr) {
      try {
        unlinkSync(tmpOut);
      } catch {
        // ignore cleanup failure
      }
      throw renameErr;
    }
    const sha256 = createHash('sha256').update(bytes, 'utf8').digest('hex');
    const failedAxes = Object.entries(probe.axes)
      .filter(([, v]) => !v.passed)
      .map(([k]) => k);
    const platformNote = probe.axes.metadata.xattrsUnsupportedPlatform
      ? `  platform-note   metadata axis extended-attribute probing requires Linux (current platform: ${probe.axes.metadata.xattrsUnsupportedPlatform})\n`
      : '';
    process.stdout.write(
      `fidelity-probe: ${failedAxes.length === 0 ? 'ok' : `failed (${failedAxes.join(', ')})`}\n` +
        platformNote +
        `  out             ${resolve(outPath)}\n` +
        `  probe-sha256    ${sha256}\n` +
        `  manifest-sha256 ${probe.manifestSha256}\n`,
    );
    return failedAxes.length === 0 ? 0 : 1;
  } catch (err) {
    process.stderr.write(
      `verify-pr fidelity-probe: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    return 1;
  }
}

if (isEntryPoint(import.meta.url, process.argv[1])) {
  process.exit(main(process.argv.slice(2)));
}
