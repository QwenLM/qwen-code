/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import path from 'node:path';
import {
  isFileAccessDeniedByPrivilegeDrop,
  isPrivilegeDropFileEnforcementActive,
  type PrivilegeDropFileAccessDeps,
  type PrivilegeDropFileStat,
} from './privilege-drop-file-access.js';
import { SHELL_GID_ENV, SHELL_UID_ENV } from './shell-privilege-drop.js';

type VirtualNode =
  | {
      kind: 'dir';
      uid: number;
      gid: number;
      mode: number;
    }
  | {
      kind: 'file';
      uid: number;
      gid: number;
      mode: number;
    }
  | {
      kind: 'symlink';
      target: string;
      uid?: number;
      gid?: number;
      mode?: number;
    };

function makeErrno(code: string, target: string): NodeJS.ErrnoException {
  const err = new Error(`${code}: ${target}`) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

function toStat(node: VirtualNode): PrivilegeDropFileStat {
  return {
    uid: node.uid ?? 0,
    gid: node.gid ?? 0,
    mode: node.mode ?? 0o777,
    isDirectory: () => node.kind === 'dir',
    isSymbolicLink: () => node.kind === 'symlink',
  };
}

function createVirtualPosixFs(
  entries: Readonly<Record<string, VirtualNode>>,
  overrides: Partial<PrivilegeDropFileAccessDeps> = {},
): PrivilegeDropFileAccessDeps {
  const nodes = new Map<string, VirtualNode>(Object.entries(entries));
  if (!nodes.has('/')) {
    nodes.set('/', { kind: 'dir', uid: 0, gid: 0, mode: 0o755 });
  }

  const normalizeKey = (p: string): string => {
    const normalized = path.posix.normalize(p);
    return normalized.length > 1 && normalized.endsWith('/')
      ? normalized.slice(0, -1)
      : normalized;
  };

  const resolveReal = (inputPath: string): string => {
    const queue = inputPath
      .split('/')
      .filter((seg) => seg.length > 0 && seg !== '.');
    let current = '/';
    let hops = 0;

    while (queue.length > 0) {
      const seg = queue.shift()!;
      if (seg === '..') {
        current = path.posix.dirname(current);
        continue;
      }
      const next = current === '/' ? `/${seg}` : `${current}/${seg}`;
      const node = nodes.get(next);
      if (!node) {
        throw makeErrno('ENOENT', next);
      }
      if (node.kind === 'symlink') {
        hops += 1;
        if (hops > 40) {
          throw makeErrno('ELOOP', next);
        }
        const targetSegs = node.target
          .split('/')
          .filter((part) => part.length > 0 && part !== '.');
        if (path.posix.isAbsolute(node.target)) {
          current = '/';
        }
        queue.unshift(...targetSegs);
        continue;
      }
      if (queue.length > 0 && node.kind !== 'dir') {
        throw makeErrno('ENOTDIR', next);
      }
      current = next;
    }

    return current;
  };

  return {
    platform: 'linux',
    getuid: () => 0,
    geteuid: () => 0,
    getgid: () => 0,
    getegid: () => 0,
    getgroups: () => [0],
    pid: 4242,
    ppid: 1001,
    cwd: () => '/mnt/workspace/w',
    lstatSync: (filePath: string) => {
      const key = normalizeKey(filePath);
      const node = nodes.get(key);
      if (!node) {
        throw makeErrno('ENOENT', key);
      }
      return toStat(node);
    },
    statSync: (filePath: string) => {
      const real = resolveReal(filePath);
      const node = nodes.get(real);
      if (!node) {
        throw makeErrno('ENOENT', real);
      }
      return toStat(node);
    },
    readlinkSync: (filePath: string) => {
      const key = normalizeKey(filePath);
      const node = nodes.get(key);
      if (!node) {
        throw makeErrno('ENOENT', key);
      }
      if (node.kind !== 'symlink') {
        throw makeErrno('EINVAL', key);
      }
      return node.target;
    },
    realpathSync: (filePath: string) => resolveReal(filePath),
    ...overrides,
  };
}

const PRIVILEGE_DROP_ENV: NodeJS.ProcessEnv = {
  [SHELL_UID_ENV]: '1000',
  [SHELL_GID_ENV]: '1000',
};

function createStandardRootDeps(
  extraNodes: Readonly<Record<string, VirtualNode>> = {},
  overrides: Partial<PrivilegeDropFileAccessDeps> = {},
): PrivilegeDropFileAccessDeps {
  return createVirtualPosixFs(
    {
      '/': { kind: 'dir', uid: 0, gid: 0, mode: 0o755 },
      '/etc': { kind: 'dir', uid: 0, gid: 0, mode: 0o755 },
      '/etc/passwd': { kind: 'file', uid: 0, gid: 0, mode: 0o644 },
      '/etc/shadow': { kind: 'file', uid: 0, gid: 42, mode: 0o640 },
      '/etc/cron.d': { kind: 'dir', uid: 0, gid: 0, mode: 0o755 },
      '/etc/data-agent': { kind: 'dir', uid: 0, gid: 0, mode: 0o755 },
      '/etc/data-agent/qwen.env': { kind: 'file', uid: 0, gid: 0, mode: 0o600 },
      '/usr': { kind: 'dir', uid: 0, gid: 0, mode: 0o755 },
      '/usr/local': { kind: 'dir', uid: 0, gid: 0, mode: 0o755 },
      '/usr/local/bin': { kind: 'dir', uid: 0, gid: 0, mode: 0o755 },
      '/root': { kind: 'dir', uid: 0, gid: 0, mode: 0o700 },
      '/root/public-inside-private.txt': {
        kind: 'file',
        uid: 0,
        gid: 0,
        mode: 0o666,
      },
      '/root/.qwen': { kind: 'dir', uid: 0, gid: 0, mode: 0o700 },
      '/root/.qwen/extension-versions': {
        kind: 'dir',
        uid: 0,
        gid: 0,
        mode: 0o755,
      },
      '/root/.qwen/extension-versions/v1': {
        kind: 'dir',
        uid: 0,
        gid: 0,
        mode: 0o755,
      },
      '/root/.qwen/extension-versions/v1/QWEN.md': {
        kind: 'file',
        uid: 0,
        gid: 0,
        mode: 0o600,
      },
      '/tmp': { kind: 'dir', uid: 0, gid: 0, mode: 0o1777 },
      '/tmp/root-owned.txt': { kind: 'file', uid: 0, gid: 0, mode: 0o644 },
      '/proc': { kind: 'dir', uid: 0, gid: 0, mode: 0o555 },
      '/proc/self': { kind: 'symlink', target: '4242' },
      '/proc/thread-self': { kind: 'symlink', target: '4242/task/4242' },
      '/proc/4242': { kind: 'dir', uid: 0, gid: 0, mode: 0o555 },
      '/proc/4242/environ': { kind: 'file', uid: 0, gid: 0, mode: 0o400 },
      '/proc/4242/cmdline': { kind: 'file', uid: 0, gid: 0, mode: 0o444 },
      '/proc/1001': { kind: 'dir', uid: 0, gid: 0, mode: 0o555 },
      '/proc/1001/environ': { kind: 'file', uid: 0, gid: 0, mode: 0o400 },
      '/proc/9999': { kind: 'dir', uid: 1000, gid: 1000, mode: 0o555 },
      '/proc/9999/status': { kind: 'file', uid: 1000, gid: 1000, mode: 0o444 },
      '/mnt': { kind: 'dir', uid: 0, gid: 0, mode: 0o755 },
      '/mnt/workspace': { kind: 'dir', uid: 0, gid: 0, mode: 0o755 },
      '/mnt/workspace/w': { kind: 'dir', uid: 0, gid: 1000, mode: 0o2775 },
      '/mnt/workspace/w/a.txt': {
        kind: 'file',
        uid: 0,
        gid: 1000,
        mode: 0o664,
      },
      '/mnt/workspace/w/agent.txt': {
        kind: 'file',
        uid: 1000,
        gid: 1000,
        mode: 0o644,
      },
      '/mnt/workspace/w/QWEN.md': {
        kind: 'file',
        uid: 0,
        gid: 0,
        mode: 0o600,
      },
      ...extraNodes,
    },
    overrides,
  );
}

describe('privilege-drop-file-access', () => {
  describe('no-op when unconfigured', () => {
    it('is inactive and allows all paths when env vars are unset', () => {
      const env: NodeJS.ProcessEnv = {};
      expect(isPrivilegeDropFileEnforcementActive(env)).toBe(false);
      expect(
        isFileAccessDeniedByPrivilegeDrop('/proc/self/environ', 'read', env),
      ).toBe(false);
      expect(
        isFileAccessDeniedByPrivilegeDrop('/etc/passwd', 'write', env),
      ).toBe(false);
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/etc/shadow',
          'read',
          { [SHELL_UID_ENV]: '', [SHELL_GID_ENV]: '' },
          { platform: 'darwin' },
        ),
      ).toBe(false);
    });
  });

  describe('fail-closed on misconfiguration, non-Linux, or mismatched identity', () => {
    it.each([
      ['only UID set', { [SHELL_UID_ENV]: '1000' }],
      ['only GID set', { [SHELL_GID_ENV]: '1000' }],
      ['UID is 0 (root)', { [SHELL_UID_ENV]: '0', [SHELL_GID_ENV]: '1000' }],
      [
        'non-numeric UID',
        { [SHELL_UID_ENV]: 'agent', [SHELL_GID_ENV]: '1000' },
      ],
      [
        'conflicting case-variant env keys',
        {
          [SHELL_UID_ENV]: '1000',
          qwen_code_shell_uid: '2000',
          [SHELL_GID_ENV]: '1000',
        },
      ],
    ])('fails closed when %s', (_label, env) => {
      const deps = createStandardRootDeps();
      expect(isPrivilegeDropFileEnforcementActive(env, deps)).toBe(true);
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/mnt/workspace/w/a.txt',
          'read',
          env,
          deps,
        ),
      ).toBe(true);
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/mnt/workspace/w/a.txt',
          'write',
          env,
          deps,
        ),
      ).toBe(true);
    });

    it('fails closed on non-Linux platforms when configured', () => {
      const deps = createStandardRootDeps({}, { platform: 'darwin' });
      expect(
        isPrivilegeDropFileEnforcementActive(PRIVILEGE_DROP_ENV, deps),
      ).toBe(true);
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/mnt/workspace/w/a.txt',
          'read',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(true);
    });

    it('fails closed when running as mismatched non-root or holding extra groups', () => {
      const mismatchedUid = createStandardRootDeps(
        {},
        {
          getuid: () => 1001,
          geteuid: () => 1001,
          getgid: () => 1000,
          getegid: () => 1000,
          getgroups: () => [1000],
        },
      );
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/mnt/workspace/w/a.txt',
          'read',
          PRIVILEGE_DROP_ENV,
          mismatchedUid,
        ),
      ).toBe(true);

      const extraGroups = createStandardRootDeps(
        {},
        {
          getuid: () => 1000,
          geteuid: () => 1000,
          getgid: () => 1000,
          getegid: () => 1000,
          getgroups: () => [1000, 0],
        },
      );
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/mnt/workspace/w/a.txt',
          'read',
          PRIVILEGE_DROP_ENV,
          extraGroups,
        ),
      ).toBe(true);
    });

    it('rejects empty paths and null bytes fail-closed', () => {
      const deps = createStandardRootDeps();
      expect(
        isFileAccessDeniedByPrivilegeDrop('', 'read', PRIVILEGE_DROP_ENV, deps),
      ).toBe(true);
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/mnt/workspace/w/a.txt\0.png',
          'read',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(true);
    });
  });

  describe('Red-Team Hole 1: privileged write blocking & workspace allow', () => {
    it('denies writes to system files, root-owned dirs, and protected extension files', () => {
      const deps = createStandardRootDeps();

      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/etc/passwd',
          'write',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(true);
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/etc/cron.d/pwn',
          'write',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(true);
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/usr/local/bin/evil',
          'write',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(true);
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/root/.qwen/extension-versions/v1/QWEN.md',
          'write',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(true);
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/root/.qwen/extension-versions/v1/new.md',
          'write',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(true);
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/etc/newdir/nested/pwn',
          'write',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(true);
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/tmp/root-owned.txt',
          'write',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(true);
    });

    it('allows reads and writes in 2775 root:1000 workspace and 1777 /tmp', () => {
      const deps = createStandardRootDeps();

      // Existing workspace files
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/mnt/workspace/w/a.txt',
          'read',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(false);
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/mnt/workspace/w/a.txt',
          'write',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(false);
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/mnt/workspace/w/agent.txt',
          'read',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(false);
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/mnt/workspace/w/agent.txt',
          'write',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(false);

      // New file & nested directories inside 2775 root:1000 workspace
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/mnt/workspace/w/new.txt',
          'write',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(false);
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/mnt/workspace/w/newdir/sub/a.txt',
          'write',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(false);

      // New file inside 1777 /tmp
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/tmp/agent-scratch.txt',
          'write',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(false);

      // Relative path resolved against cwd (/mnt/workspace/w)
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          'a.txt',
          'write',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(false);
    });
  });

  describe('Red-Team Hole 2: /proc self/parent & privileged read blocking', () => {
    it('denies reads on /proc/self, /proc/thread-self, /proc/<pid>, and /proc/<ppid>', () => {
      const deps = createStandardRootDeps();

      for (const procPath of [
        '/proc/self',
        '/proc/self/environ',
        '/proc/self/cmdline',
        '/proc/thread-self',
        '/proc/thread-self/environ',
        '/proc/4242',
        '/proc/4242/environ',
        '/proc/4242/cmdline',
        '/proc/1001',
        '/proc/1001/environ',
        '///proc//self/environ',
      ]) {
        expect(
          isFileAccessDeniedByPrivilegeDrop(
            procPath,
            'read',
            PRIVILEGE_DROP_ENV,
            deps,
          ),
        ).toBe(true);
      }

      // Unrelated PID owned by target uid remains readable (no false prefix match)
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/proc/9999/status',
          'read',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(false);
    });

    it('still blocks /proc self/parent even when already running as exact target non-root', () => {
      const exactNonRootDeps = createStandardRootDeps(
        {
          '/mnt/workspace/w/proc-link': {
            kind: 'symlink',
            target: '/proc/self/environ',
          },
          '/mnt/workspace/w/dangling-proc': {
            kind: 'symlink',
            target: '/proc/self/nonexistent',
          },
        },
        {
          getuid: () => 1000,
          geteuid: () => 1000,
          getgid: () => 1000,
          getegid: () => 1000,
          getgroups: () => [],
        },
      );

      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/proc/self/environ',
          'read',
          PRIVILEGE_DROP_ENV,
          exactNonRootDeps,
        ),
      ).toBe(true);
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/proc/4242/cmdline',
          'read',
          PRIVILEGE_DROP_ENV,
          exactNonRootDeps,
        ),
      ).toBe(true);
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/mnt/workspace/w/proc-link',
          'read',
          PRIVILEGE_DROP_ENV,
          exactNonRootDeps,
        ),
      ).toBe(true);
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/mnt/workspace/w/dangling-proc',
          'read',
          PRIVILEGE_DROP_ENV,
          exactNonRootDeps,
        ),
      ).toBe(true);
      // Normal workspace file skips synthetic DAC (kernel enforces it)
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/mnt/workspace/w/a.txt',
          'read',
          PRIVILEGE_DROP_ENV,
          exactNonRootDeps,
        ),
      ).toBe(false);
    });

    it('denies reads on /etc/shadow, 0600 env files, and 0600 QWEN.md', () => {
      const deps = createStandardRootDeps();

      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/etc/shadow',
          'read',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(true);
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/etc/data-agent/qwen.env',
          'read',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(true);
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/mnt/workspace/w/QWEN.md',
          'read',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(true);
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/root/.qwen/extension-versions/v1/QWEN.md',
          'read',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(true);
    });

    it('allows reading world-readable files and returns false on ENOENT with traversable ancestors', () => {
      const deps = createStandardRootDeps();

      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/etc/passwd',
          'read',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(false);
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/mnt/workspace/w/does-not-exist.txt',
          'read',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(false);
    });
  });

  describe('POSIX DAC subtle edge cases', () => {
    it('enforces ancestor execute (x) bit even on 0666 children', () => {
      const deps = createStandardRootDeps();

      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/root/public-inside-private.txt',
          'read',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(true);
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/root/public-inside-private.txt',
          'write',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(true);
      // Even non-existent reads inside a 0700 dir are denied (no existence oracle)
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/root/does-not-exist.txt',
          'read',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(true);
    });

    it('requires both r and x when reading a directory', () => {
      const deps = createStandardRootDeps({
        '/tmp/read-only-dir': { kind: 'dir', uid: 0, gid: 0, mode: 0o444 },
        '/tmp/exec-only-dir': { kind: 'dir', uid: 0, gid: 0, mode: 0o111 },
        '/tmp/exec-only-dir/open.txt': {
          kind: 'file',
          uid: 0,
          gid: 0,
          mode: 0o644,
        },
      });

      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/tmp/read-only-dir',
          'read',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(true);
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/tmp/exec-only-dir',
          'read',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(true);
      // In POSIX, reading a 0644 file inside a 0111 dir is allowed
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/tmp/exec-only-dir/open.txt',
          'read',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(false);
    });

    it('enforces POSIX owner-precedence and group-precedence (no fallthrough)', () => {
      const deps = createStandardRootDeps({
        '/mnt/workspace/w/owner-locked.txt': {
          kind: 'file',
          uid: 1000,
          gid: 1000,
          mode: 0o077,
        },
        '/mnt/workspace/w/group-locked.txt': {
          kind: 'file',
          uid: 0,
          gid: 1000,
          mode: 0o607,
        },
      });

      // Owner is 1000 with 000 owner bits -> denied despite group/other 77
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/mnt/workspace/w/owner-locked.txt',
          'read',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(true);
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/mnt/workspace/w/owner-locked.txt',
          'write',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(true);

      // Group is 1000 with 000 group bits -> denied despite other 7
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/mnt/workspace/w/group-locked.txt',
          'read',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(true);
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/mnt/workspace/w/group-locked.txt',
          'write',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(true);
    });

    it('blocks symlinks to protected targets, dangling symlinks into root dirs, and symlink loops', () => {
      const deps = createStandardRootDeps({
        '/mnt/workspace/w/link-passwd': {
          kind: 'symlink',
          target: '/etc/passwd',
        },
        '/mnt/workspace/w/link-proc': {
          kind: 'symlink',
          target: '/proc/self/environ',
        },
        '/mnt/workspace/w/link-qwen-md': {
          kind: 'symlink',
          target: '/mnt/workspace/w/QWEN.md',
        },
        '/mnt/workspace/w/dangling-cron': {
          kind: 'symlink',
          target: '/etc/cron.d/pwn',
        },
        '/mnt/workspace/w/dangling-ok': {
          kind: 'symlink',
          target: 'brand-new.txt',
        },
        '/mnt/workspace/w/loop-a': {
          kind: 'symlink',
          target: 'loop-b',
        },
        '/mnt/workspace/w/loop-b': {
          kind: 'symlink',
          target: 'loop-a',
        },
        '/mnt/workspace/w/link-to-etc-sub': {
          kind: 'symlink',
          target: '/etc/cron.d',
        },
        '/root/escape-to-tmp': {
          kind: 'symlink',
          target: '/tmp/root-owned.txt',
        },
      });

      // Symlink to /etc/passwd: write denied, read allowed
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/mnt/workspace/w/link-passwd',
          'write',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(true);
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/mnt/workspace/w/link-passwd',
          'read',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(false);

      // Symlink to /proc/self/environ & 0600 QWEN.md: read denied
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/mnt/workspace/w/link-proc',
          'read',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(true);
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/mnt/workspace/w/link-qwen-md',
          'read',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(true);

      // Dangling symlink into /etc/cron.d/pwn: write denied
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/mnt/workspace/w/dangling-cron',
          'write',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(true);

      // Dangling symlink inside writable workspace: write allowed
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/mnt/workspace/w/dangling-ok',
          'write',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(false);

      // Symlink loop: fail closed
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/mnt/workspace/w/loop-a',
          'read',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(true);

      // Symlink + '..' traversal into /etc/shadow: denied
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/mnt/workspace/w/link-to-etc-sub/../shadow',
          'read',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(true);

      // Symlink inside 0700 /root pointing to /tmp: denied because /root lacks x
      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/root/escape-to-tmp',
          'read',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(true);
    });

    it('fails closed on unexpected filesystem errors (EACCES, ENOTDIR, EIO)', () => {
      const deps = createStandardRootDeps(
        {},
        {
          lstatSync: (filePath: string) => {
            if (filePath === '/') {
              return {
                uid: 0,
                gid: 0,
                mode: 0o755,
                isDirectory: () => true,
                isSymbolicLink: () => false,
              };
            }
            throw makeErrno('EIO', filePath);
          },
          realpathSync: (filePath: string) => {
            throw makeErrno('ENOENT', filePath);
          },
        },
      );

      expect(
        isFileAccessDeniedByPrivilegeDrop(
          '/mnt/workspace/w/a.txt',
          'read',
          PRIVILEGE_DROP_ENV,
          deps,
        ),
      ).toBe(true);
    });
  });
});
