/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GIT_ENV_RESTORED_KEYS,
  LOADER_ALLOWED_CONFIG_KEYS,
  LOADER_ALLOWED_ENVIRONMENT_KEYS,
} from './load-simple-git.js';
import { NO_EXEC_CONFIG_SETTINGS } from './gitUtils.js';
import { GIT_METADATA_RESTORE_KEYS } from './git-branches.js';

describe('loadSimpleGit', () => {
  beforeEach(() => {
    // The loader enumerates ambient indexed operator config
    // (GIT_CONFIG_COUNT/KEY_n/VALUE_n/PARAMETERS) into every client's
    // allowlist, so clear it: the exact-allowlist assertions must not
    // depend on the runner's environment.
    for (const key of Object.keys(process.env)) {
      if (/^GIT_CONFIG_(?:COUNT|PARAMETERS|KEY_\d+|VALUE_\d+)$/i.test(key)) {
        vi.stubEnv(key, undefined);
      }
    }
  });

  afterEach(() => {
    vi.doUnmock('simple-git');
    vi.resetModules();
    vi.unstubAllEnvs();
  });

  it('uses named exports and single-flights concurrent loads', async () => {
    const simpleGit = vi.fn();
    const CheckRepoActions = { IS_REPO_ROOT: 'root' };
    vi.doMock('simple-git', () => ({ CheckRepoActions, simpleGit }));
    const { loadSimpleGit } = await import('./load-simple-git.js');

    const first = loadSimpleGit();
    const second = loadSimpleGit();

    expect(second).toBe(first);
    const loaded = await first;
    expect(loaded.CheckRepoActions).toBe(CheckRepoActions);

    loaded.simpleGit('/repo');
    expect(simpleGit).toHaveBeenCalledWith('/repo', {
      config: ['core.fsmonitor=', 'log.showSignature=false'],
      unsafe: { allowUnsafeFsMonitor: true },
      allowConfig: LOADER_ALLOWED_CONFIG_KEYS,
      allowEnvironment: LOADER_ALLOWED_ENVIRONMENT_KEYS,
    });
  });

  it('keeps the guard last and preserves caller options', async () => {
    const simpleGit = vi.fn();
    vi.doMock('simple-git', () => ({
      CheckRepoActions: { IS_REPO_ROOT: 'root' },
      simpleGit,
    }));
    const { loadSimpleGit } = await import('./load-simple-git.js');
    const { simpleGit: guarded } = await loadSimpleGit();

    guarded('/repo', {
      config: ['core.quotepath=false'],
      allowConfig: ['core.splitIndex'],
      unsafe: { allowUnsafeHooksPath: true },
    });

    // Git honours the last `-c` for a key, so ours has to come after any the
    // caller supplied.
    expect(simpleGit).toHaveBeenCalledWith('/repo', {
      config: [
        'core.quotepath=false',
        'core.fsmonitor=',
        'log.showSignature=false',
      ],
      unsafe: { allowUnsafeHooksPath: true, allowUnsafeFsMonitor: true },
      allowConfig: [...LOADER_ALLOWED_CONFIG_KEYS, 'core.splitIndex'],
      allowEnvironment: LOADER_ALLOWED_ENVIRONMENT_KEYS,
    });
  });

  it('guards the options-only and no-argument overloads', async () => {
    const simpleGit = vi.fn();
    vi.doMock('simple-git', () => ({
      CheckRepoActions: { IS_REPO_ROOT: 'root' },
      simpleGit,
    }));
    const { loadSimpleGit } = await import('./load-simple-git.js');
    const { simpleGit: guarded } = await loadSimpleGit();

    guarded({ baseDir: '/repo' });
    expect(simpleGit).toHaveBeenLastCalledWith({
      baseDir: '/repo',
      config: ['core.fsmonitor=', 'log.showSignature=false'],
      unsafe: { allowUnsafeFsMonitor: true },
      allowConfig: LOADER_ALLOWED_CONFIG_KEYS,
      allowEnvironment: LOADER_ALLOWED_ENVIRONMENT_KEYS,
    });

    guarded();
    expect(simpleGit).toHaveBeenLastCalledWith({
      config: ['core.fsmonitor=', 'log.showSignature=false'],
      unsafe: { allowUnsafeFsMonitor: true },
      allowConfig: LOADER_ALLOWED_CONFIG_KEYS,
      allowEnvironment: LOADER_ALLOWED_ENVIRONMENT_KEYS,
    });
  });

  it('unwraps a default-only CommonJS chunk', async () => {
    const simpleGit = Object.assign(vi.fn(), {
      CheckRepoActions: { IS_REPO_ROOT: 'root' },
    });
    Object.assign(simpleGit, { simpleGit });
    vi.doMock('simple-git', () => ({
      CheckRepoActions: undefined,
      simpleGit: undefined,
      default: simpleGit,
    }));
    const { loadSimpleGit } = await import('./load-simple-git.js');

    const loaded = await loadSimpleGit();
    expect(loaded.CheckRepoActions).toBe(simpleGit.CheckRepoActions);
    loaded.simpleGit('/repo');
    expect(simpleGit).toHaveBeenCalledWith('/repo', {
      config: ['core.fsmonitor=', 'log.showSignature=false'],
      unsafe: { allowUnsafeFsMonitor: true },
      allowConfig: LOADER_ALLOWED_CONFIG_KEYS,
      allowEnvironment: LOADER_ALLOWED_ENVIRONMENT_KEYS,
    });
  });

  it('rejects an unexpected module shape', async () => {
    vi.doMock('simple-git', () => ({
      CheckRepoActions: undefined,
      simpleGit: undefined,
      default: {},
    }));
    const { loadSimpleGit } = await import('./load-simple-git.js');

    await expect(loadSimpleGit()).rejects.toThrow(
      'simple-git module does not match the expected API',
    );
  });

  it('does not emit SIMPLE_GIT_UNLISTED_CONFIG for loader-injected config keys', async () => {
    const emitWarningSpy = vi
      .spyOn(process, 'emitWarning')
      .mockImplementation(() => {});
    try {
      const { loadSimpleGit } = await import('./load-simple-git.js');
      const { simpleGit: guarded } = await loadSimpleGit();
      await expect(guarded().version()).resolves.toBeDefined();
      const unlistedWarnings = emitWarningSpy.mock.calls.filter((call) => {
        const args = call as readonly unknown[];
        const optionsOrCode = args[1];
        const codeArg = args[2];
        const code =
          typeof optionsOrCode === 'object' && optionsOrCode !== null
            ? (optionsOrCode as { code?: string }).code
            : typeof codeArg === 'string'
              ? codeArg
              : undefined;
        return (
          code === 'SIMPLE_GIT_UNLISTED_CONFIG' ||
          String(args[0]).includes('log.showsignature')
        );
      });
      expect(unlistedWarnings).toEqual([]);
    } finally {
      emitWarningSpy.mockRestore();
    }
  });

  it('allowlists every non-fsmonitor config key injected by NO_EXEC_CONFIG_SETTINGS', () => {
    const injectedKeys = NO_EXEC_CONFIG_SETTINGS.map((entry) =>
      entry.slice(0, entry.indexOf('=')).toLowerCase(),
    ).filter((key) => key !== 'core.fsmonitor');
    const allowedKeys = LOADER_ALLOWED_CONFIG_KEYS.map((key) =>
      key.toLowerCase(),
    );
    expect(allowedKeys).toEqual(expect.arrayContaining(injectedKeys));
  });

  it('lets gitEnv-restored guarded variables through the v4 env guard', async () => {
    // Unmocked: the real simple-git v4 client throws on a task env naming a
    // guarded variable the client did not opt into. gitEnv() restores these
    // operator-set variables by design, so the loader must name them.
    vi.stubEnv('GIT_SSL_CAINFO', '/tmp/ci-test-ca.pem');
    vi.stubEnv('GIT_AUTHOR_NAME', 'CI User');
    const { loadSimpleGit } = await import('./load-simple-git.js');
    const { gitEnv } = await import('./git-branches.js');
    const { simpleGit: guarded } = await loadSimpleGit();

    const git = guarded().env(gitEnv());
    expect(gitEnv()['GIT_SSL_CAINFO']).toBe('/tmp/ci-test-ca.pem');
    expect(gitEnv()['GIT_AUTHOR_NAME']).toBe('CI User');
    await expect(git.version()).resolves.toBeDefined();
  });

  // The witness is a POSIX shell script: Windows has no `#!/bin/sh` and the
  // batch equivalent would test cmd.exe quoting rather than the env guard.
  it.skipIf(process.platform === 'win32')(
    'keeps the ambient operator configuration for clients that never set .env()',
    async () => {
      // Unmocked: v4's guard deletes every guarded key the client did not name,
      // not only the ones a task env sets. The extension git client returns
      // before `.env()` on the default policy, so an operator's SSH identity,
      // TLS client certificate, no-prompt switch and dedicated global config
      // have to survive in the child or the install fails (publickey denial,
      // TLS handshake failure, the #13447 /dev/tty hang, lost credentials).
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-env-shim-'));
      const shim = path.join(dir, 'shim');
      const dump = path.join(dir, 'env.txt');
      const ambient = {
        GIT_SSH_COMMAND: 'ssh -i /tmp/operator-key',
        GIT_SSL_CERT: '/tmp/operator-client.pem',
        GIT_SSL_KEY: '/tmp/operator-client.key',
        GIT_SSH_VARIANT: 'ssh',
        GIT_TERMINAL_PROMPT: '0',
        GIT_CONFIG_GLOBAL: '/tmp/operator-gitconfig',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_SYSTEM: '/tmp/operator-system-gitconfig',
        // The indexed command-scoped config: an operator's safe.directory
        // answer to dubious ownership or an injected credential header.
        // allowEnvironment matches exact lowercase names with no wildcard,
        // so the loader must enumerate the ambient instances — dropping
        // that enumeration turns this red.
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'safe.directory',
        GIT_CONFIG_VALUE_0: '/data/team-checkout',
        GIT_CONFIG_PARAMETERS: "'safe.directory'=*",
      };
      fs.writeFileSync(shim, `#!/bin/sh\nenv > '${dump}'\nexit 1\n`);
      fs.chmodSync(shim, 0o755);
      try {
        for (const [key, value] of Object.entries(ambient)) {
          vi.stubEnv(key, value);
        }
        const { loadSimpleGit } = await import('./load-simple-git.js');
        const { simpleGit: guarded } = await loadSimpleGit();

        const git = guarded({ binary: shim });
        // The shim exits non-zero on purpose; what matters is the environment
        // its child received, not how simple-git reports the failure.
        await git.raw(['version']).catch(() => undefined);
        const childEnv = fs.readFileSync(dump, 'utf8');
        for (const [key, value] of Object.entries(ambient)) {
          expect(childEnv).toContain(`${key}=${value}`);
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('allowlists every guarded key gitEnv() restores', async () => {
    // Stub from the exported restore set, not from the loader's constant:
    // adding a key to gitEnv()'s set without mirroring it into the loader
    // must turn this red, which a stub list copied from the constant cannot
    // do (the new key would never appear in gitEnv()'s output here).
    for (const key of GIT_METADATA_RESTORE_KEYS) {
      vi.stubEnv(key, `stub-${key}`);
    }
    vi.stubEnv('GIT_ALLOW_PROTOCOL', 'https:ssh');
    const { gitEnv } = await import('./git-branches.js');

    const restored = Object.keys(gitEnv()).filter((key) =>
      key.startsWith('GIT_'),
    );
    expect(restored.sort()).toEqual([...GIT_ENV_RESTORED_KEYS].sort());
    // The loader's own list is what reaches allowEnvironment; deriving both
    // sides from the same constant would keep a dropped key green.
    expect(LOADER_ALLOWED_ENVIRONMENT_KEYS).toEqual(
      expect.arrayContaining(restored),
    );
  });
});
