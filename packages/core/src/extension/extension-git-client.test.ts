/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { simpleGit } from 'simple-git';
import type { SimpleGit, SimpleGitFactory, SimpleGitOptions } from 'simple-git';
import { createExtensionGitClient } from './extension-git-client.js';

const realSimpleGit = ((
  baseDir: string,
  options?: Partial<SimpleGitOptions>,
) => {
  const binary = process.env['QWEN_CI_REAL_GIT'];
  return simpleGit(baseDir, binary ? { ...options, binary } : options);
}) as SimpleGitFactory;

describe('createExtensionGitClient', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'extension-git-client-'));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  // Keep this as the first real-client test in the file: simple-git
  // deduplicates SIMPLE_GIT_UNLISTED_CONFIG warnings per key in a
  // module-scoped Set (not reset by vi.resetModules() for externalized
  // dependencies), so running another pinned-networkConfig test first would
  // mask regressions in the networkConfig allowConfig derivation.
  it('does not emit SIMPLE_GIT_UNLISTED_CONFIG for pinned networkConfig or allowlisted argv config', async () => {
    const emitWarningSpy = vi
      .spyOn(process, 'emitWarning')
      .mockImplementation(() => {});
    try {
      const git = createExtensionGitClient(realSimpleGit, {
        baseDir: tempDir,
        networkPolicy: 'public',
        networkConfig: [
          'http.curloptResolve=git.example.com:443:8.8.8.8',
          'http.followRedirects=false',
          'http.proxy=',
          'protocol.allow=never',
          'protocol.https.allow=always',
        ],
        allowConfig: ['core.symlinks'],
      });

      await expect(
        git.raw(['-c', 'core.symlinks=true', '--version']),
      ).resolves.toBeDefined();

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
        return code === 'SIMPLE_GIT_UNLISTED_CONFIG';
      });
      expect(unlistedWarnings).toEqual([]);
    } finally {
      emitWarningSpy.mockRestore();
    }
  });

  it('runs authenticated Git commands with pinned network config', async () => {
    let spawned = false;
    const git = createExtensionGitClient(realSimpleGit, {
      baseDir: tempDir,
      networkPolicy: 'public',
      networkConfig: [
        'http.curloptResolve=git.example.com:443:8.8.8.8',
        'http.followRedirects=false',
        'http.proxy=',
        'protocol.allow=never',
        'protocol.https.allow=always',
      ],
      authentication: {
        source: 'https://git.example.com/owner/repo.git',
        credential: { username: 'user', password: 'token' },
      },
    });
    git.outputHandler(() => {
      spawned = true;
    });

    await expect(git.version()).resolves.toBeDefined();
    expect(spawned).toBe(true);
  });

  it('runs authenticated Git commands without pinned network config', async () => {
    let spawned = false;
    const git = createExtensionGitClient(realSimpleGit, {
      baseDir: tempDir,
      authentication: {
        source: 'https://git.example.com/owner/repo.git',
        credential: { username: 'user', password: 'token' },
      },
    });
    git.outputHandler(() => {
      spawned = true;
    });

    await expect(git.version()).resolves.toBeDefined();
    expect(spawned).toBe(true);
  });

  it.each([
    'http://git.example.com/owner/repo.git',
    '--upload-pack=attacker-command',
    'https://github.com\\@attacker.example/repo.git',
    'https://user:pass@git.example.com/owner/repo.git',
    'https://git.example.com/owner/repo.git\n',
  ])('rejects unsafe credentialed Git source %s', (source) => {
    expect(() =>
      createExtensionGitClient(realSimpleGit, {
        baseDir: tempDir,
        authentication: {
          source,
          credential: { username: 'user', password: 'token' },
        },
      }),
    ).toThrow(
      'Credentialed Git operations require a valid HTTPS repository URL.',
    );
  });

  it.each([
    ['alias', 'https://github.com/owner/alias-service.git'],
    [
      'credential helper',
      'https://git.example.com/owner/credential.helper.git',
    ],
    // argv-parser 3.0.0 added these unanchored matchers; a URL containing one
    // would fail the credentialed client pre-spawn unless the category is
    // enabled for the product-generated extraHeader key.
    ['include path', 'https://git.example.com/owner/include.path/repo.git'],
    ['includeif', 'https://git.example.com/owner/includeif.x/repo.git'],
    ['includeif without a dot', 'https://git.example.com/owner/includeifx'],
    [
      'submodule update',
      'https://git.example.com/owner/submodule.update/repo.git',
    ],
    ['tar command', 'https://git.example.com/owner/tar.command/repo.git'],
    ['trailer cmd', 'https://git.example.com/owner/trailer.cmd/repo.git'],
    [
      'trailer command',
      'https://git.example.com/owner/trailer.command/repo.git',
    ],
    ['difftool cmd', 'https://git.example.com/owner/difftool.cmd/repo.git'],
    ['difftool path', 'https://git.example.com/owner/difftool.path/repo.git'],
    ['filter process', 'https://git.example.com/owner/filter.process/repo.git'],
    [
      'gpg default key command',
      'https://git.example.com/owner/gpg.defaultkeycommand/repo.git',
    ],
    [
      'interactive diff filter',
      'https://git.example.com/owner/interactive.difffilter/repo.git',
    ],
    ['pager', 'https://git.example.com/owner/pagerx/repo.git'],
    [
      'uploadpack pack objects hook',
      'https://git.example.com/owner/uploadpack.packobjectshook/repo.git',
    ],
    ['url insteadof', 'https://git.example.com/owner/urlxx.insteadof/repo.git'],
  ])(
    'runs authenticated Git commands when the URL contains %s text',
    async (_label, source) => {
      let spawned = false;
      const git = createExtensionGitClient(realSimpleGit, {
        baseDir: tempDir,
        authentication: {
          source,
          credential: { username: 'user', password: 'token' },
        },
      });
      git.outputHandler(() => {
        spawned = true;
      });

      await expect(git.version()).resolves.toBeDefined();
      expect(spawned).toBe(true);
    },
  );

  it('does not allow unrelated unsafe config for a URL false positive', async () => {
    let spawned = false;
    const git = createExtensionGitClient(realSimpleGit, {
      baseDir: tempDir,
      authentication: {
        source: 'https://github.com/owner/alias-service.git',
        credential: { username: 'user', password: 'token' },
      },
    });
    git.outputHandler(() => {
      spawned = true;
    });

    await expect(
      git.raw(['-c', 'credential.helper=store', '--version']),
    ).rejects.toThrow('allowUnsafeCredentialHelper');
    expect(spawned).toBe(false);
  });

  it('does not inherit Git config count for anonymous public commands', async () => {
    vi.stubEnv('GIT_CONFIG_COUNT', '1');
    vi.stubEnv('GIT_CONFIG_KEY_0', 'http.extraHeader');
    vi.stubEnv('GIT_CONFIG_VALUE_0', 'Authorization: Basic external');
    let spawned = false;
    const git = createExtensionGitClient(realSimpleGit, {
      baseDir: tempDir,
      networkPolicy: 'public',
    });
    git.outputHandler(() => {
      spawned = true;
    });

    await expect(git.version()).resolves.toBeDefined();
    expect(spawned).toBe(true);
  });

  it('does not inherit ambient secrets into restricted environments', () => {
    vi.stubEnv('GITHUB_TOKEN', 'ambient-github-token');
    vi.stubEnv('gh_token', 'ambient-gh-token');
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'ambient-aws-secret');
    const environments: Array<Record<string, string>> = [];
    const fakeGit = {
      env: (environment: Record<string, string>) => {
        environments.push(environment);
        return fakeGit;
      },
    } as unknown as SimpleGit;
    const factory = (() => fakeGit) as unknown as SimpleGitFactory;

    createExtensionGitClient(factory, {
      baseDir: tempDir,
      networkPolicy: 'public',
    });
    createExtensionGitClient(factory, {
      baseDir: tempDir,
      authentication: {
        source: 'https://git.example.com/owner/repo.git',
        credential: { username: 'user', password: 'token' },
      },
    });

    expect(environments).toHaveLength(2);
    for (const environment of environments) {
      expect(environment).not.toHaveProperty('GITHUB_TOKEN');
      expect(environment).not.toHaveProperty('gh_token');
      expect(environment).not.toHaveProperty('AWS_SECRET_ACCESS_KEY');
      expect(environment).toHaveProperty('GIT_CONFIG_NOSYSTEM', '1');
    }
    expect(environments[1]).toHaveProperty(
      'GIT_CONFIG_KEY_0',
      'http.https://git.example.com/owner/repo.git.extraHeader',
    );
  });

  // Regression for #13447: loading an extension whose Git source needs
  // authentication hung every startup. Git reads its credential prompt from
  // /dev/tty, which the Ink TUI already holds in raw mode, so the prompt can
  // be neither answered nor dismissed and nothing upstream cancels it.
  // GIT_CONFIG_GLOBAL=/dev/null also drops the user's credential helper, so
  // there is no non-interactive fallback left. Pin the same guard the rest of
  // the repo pins (review/lib/git.ts, review-worktree-lease.ts,
  // team-memory-sync.ts, ssh-workspace-script.ts) so it fails fast instead.
  it('disables terminal credential prompts in restricted environments', () => {
    vi.stubEnv('PATH', '/stubbed/bin');
    vi.stubEnv('TMPDIR', '/stubbed/tmp');
    const environments: Array<Record<string, string>> = [];
    const fakeGit = {
      env: (environment: Record<string, string>) => {
        environments.push(environment);
        return fakeGit;
      },
    } as unknown as SimpleGit;
    const factory = (() => fakeGit) as unknown as SimpleGitFactory;

    createExtensionGitClient(factory, {
      baseDir: tempDir,
      networkPolicy: 'public',
    });
    createExtensionGitClient(factory, {
      baseDir: tempDir,
      networkPolicy: 'public',
      authentication: {
        source: 'https://git.example.com/owner/repo.git',
        credential: { username: 'user', password: 'token' },
      },
    });

    expect(environments).toHaveLength(2);
    for (const environment of environments) {
      expect(environment).toHaveProperty('GIT_TERMINAL_PROMPT', '0');
      // The rest of the allowlist must be unchanged by adding the guard.
      expect(environment).toHaveProperty('GIT_CONFIG_NOSYSTEM', '1');
      expect(environment).toHaveProperty('GIT_CONFIG_GLOBAL', '/dev/null');
      expect(environment).toHaveProperty('PATH', '/stubbed/bin');
      expect(environment).toHaveProperty('TMPDIR', '/stubbed/tmp');
    }
    expect(environments[1]).toHaveProperty('GIT_CONFIG_COUNT', '1');
    expect(environments[1]).toHaveProperty(
      'GIT_CONFIG_VALUE_0',
      `Authorization: Basic ${Buffer.from('user:token', 'utf8').toString('base64')}`,
    );
  });

  it('allowlists every guarded key the restricted environment sets', () => {
    // v4 throws when the task env names a guarded key the client did not opt
    // into, so a key added to the environment without reaching the allow list
    // fails every credentialed or public install before git spawns.
    const allowlists: string[][] = [];
    const environments: Array<Record<string, string>> = [];
    const fakeGit = {
      env: (environment: Record<string, string>) => {
        environments.push(environment);
        return fakeGit;
      },
    } as unknown as SimpleGit;
    const factory = ((_baseDir: string, options?: SimpleGitOptions) => {
      allowlists.push([...(options?.allowEnvironment ?? [])]);
      return fakeGit;
    }) as unknown as SimpleGitFactory;

    createExtensionGitClient(factory, {
      baseDir: tempDir,
      networkPolicy: 'public',
    });
    createExtensionGitClient(factory, {
      baseDir: tempDir,
      networkPolicy: 'public',
      authentication: {
        source: 'https://git.example.com/owner/repo.git',
        credential: { username: 'user', password: 'token' },
      },
    });

    expect(environments).toHaveLength(2);
    for (const [index, environment] of environments.entries()) {
      const guarded = Object.keys(environment).filter((key) =>
        key.toUpperCase().startsWith('GIT_'),
      );
      expect(guarded.length).toBeGreaterThan(0);
      expect(allowlists[index]).toEqual(expect.arrayContaining(guarded));
    }
  });

  it('derives allowConfig from pinned networkConfig and explicit static allowConfig', () => {
    const receivedOptions: Array<Partial<SimpleGitOptions> | undefined> = [];
    const fakeGit = {
      env: () => fakeGit,
    } as unknown as SimpleGit;
    const factory = ((
      _baseDir: string,
      options?: Partial<SimpleGitOptions>,
    ) => {
      receivedOptions.push(options);
      return fakeGit;
    }) as unknown as SimpleGitFactory;

    const pinnedConfig = [
      'http.curloptResolve=git.example.com:443:8.8.8.8',
      'http.followRedirects=false',
      'http.proxy=',
      'protocol.allow=never',
      'protocol.https.allow=always',
    ];

    createExtensionGitClient(factory, {
      baseDir: tempDir,
    });
    createExtensionGitClient(factory, {
      baseDir: tempDir,
      networkPolicy: 'public',
      networkConfig: pinnedConfig,
    });
    createExtensionGitClient(factory, {
      baseDir: tempDir,
      networkPolicy: 'public',
      networkConfig: pinnedConfig,
      allowConfig: ['core.symlinks'],
    });

    expect(receivedOptions[0]?.allowConfig).toBeUndefined();
    expect(receivedOptions[1]?.allowConfig).toEqual([
      'http.curloptResolve',
      'http.followRedirects',
      'http.proxy',
      'protocol.allow',
      'protocol.https.allow',
    ]);
    expect(receivedOptions[2]?.allowConfig).toEqual([
      'http.curloptResolve',
      'http.followRedirects',
      'http.proxy',
      'protocol.allow',
      'protocol.https.allow',
      'core.symlinks',
    ]);
  });
});
