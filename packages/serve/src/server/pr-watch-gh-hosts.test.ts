/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ghConfigDir,
  isAllowedPrSelectorHost,
  readGhConfiguredHosts,
  readGhConfiguredUsers,
} from './pr-watch-gh-hosts.js';

let root: string;
let logs: string[];

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'pr-watch-gh-hosts-'));
  logs = [];
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Write a hosts.yml under a fresh config dir and return its env. */
function configWith(content: string): Record<string, string> {
  const dir = path.join(root, 'gh-config');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'hosts.yml'), content, 'utf8');
  return { GH_CONFIG_DIR: dir };
}

function read(env: Record<string, string | undefined>): string[] {
  return [...readGhConfiguredHosts(env, (m) => logs.push(m))].sort();
}

/** Read a hosts.yml while capturing everything the library emits itself. */
function readCapturingEmissions(content: string): {
  hosts: string[];
  emitted: string;
} {
  const env = configWith(content);
  const spy = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
  try {
    const hosts = read(env);
    // Capture before restoring: mockRestore clears the call history, so
    // reading it afterwards makes the containment assertion vacuous.
    const emitted = spy.mock.calls.map((call) => String(call[0])).join('\n');
    return { hosts, emitted };
  } finally {
    spy.mockRestore();
  }
}

describe('ghConfigDir', () => {
  it('prefers GH_CONFIG_DIR over every other source', () => {
    expect(
      ghConfigDir({
        GH_CONFIG_DIR: '/explicit',
        XDG_CONFIG_HOME: '/xdg',
        HOME: '/home/u',
      }),
    ).toBe('/explicit');
  });

  it('falls back to XDG_CONFIG_HOME/gh, then HOME/.config/gh', () => {
    expect(ghConfigDir({ XDG_CONFIG_HOME: '/xdg', HOME: '/home/u' })).toBe(
      path.join('/xdg', 'gh'),
    );
    expect(ghConfigDir({ HOME: '/home/u' })).toBe(
      path.join('/home/u', '.config', 'gh'),
    );
  });

  it('returns undefined when no source is set', () => {
    expect(ghConfigDir({})).toBeUndefined();
  });

  it('ignores an empty GH_CONFIG_DIR rather than reading the cwd', () => {
    // An empty string is unset in templated env files; treating it as a path
    // would read ./hosts.yml from the daemon's working directory.
    expect(ghConfigDir({ GH_CONFIG_DIR: '', HOME: '/home/u' })).toBe(
      path.join('/home/u', '.config', 'gh'),
    );
  });

  it('uses %AppData%/GitHub CLI on Windows', () => {
    // Stubbed rather than gated on the host platform: the PR CI profile skips
    // the Windows lane, so a runIf(win32) test would merge never having run.
    const platform = vi
      .spyOn(process, 'platform', 'get')
      .mockReturnValue('win32');
    try {
      expect(ghConfigDir({ APPDATA: 'C:\\Users\\u\\AppData\\Roaming' })).toBe(
        path.join('C:\\Users\\u\\AppData\\Roaming', 'GitHub CLI'),
      );
      // No APPDATA: the Windows branch falls through to HOME like the others.
      expect(ghConfigDir({ HOME: '/home/u' })).toBe(
        path.join('/home/u', '.config', 'gh'),
      );
    } finally {
      platform.mockRestore();
    }
  });
});

describe('readGhConfiguredHosts', () => {
  it('returns an empty set when no config dir can be resolved', () => {
    expect(read({})).toEqual([]);
    expect(logs).toEqual([]);
  });

  it('returns an empty set when hosts.yml is absent, without logging', () => {
    const dir = path.join(root, 'empty-config');
    mkdirSync(dir, { recursive: true });
    expect(read({ GH_CONFIG_DIR: dir })).toEqual([]);
    expect(logs).toEqual([]);
  });

  it('reads the mapping keys and normalises them', () => {
    const env = configWith(
      [
        'github.com:',
        '  oauth_token: secret-token-value',
        '  user: someone',
        'GHE.Example.COM:',
        '  oauth_token: another-secret',
        'www.github.com:',
        '  user: someone',
        '',
      ].join('\n'),
    );
    expect(read(env)).toEqual(['ghe.example.com', 'github.com']);
  });

  it('drops a port so the host matches the port-free watch identity', () => {
    // pullRequestKey drops the port from a binding URL, so a configured host
    // that kept one would never match any watch identity.
    const env = configWith('ghe.example.com:8443:\n  user: someone\n');
    expect(read(env)).toEqual(['ghe.example.com']);
  });

  it('keeps non-default ports and enterprise www. when keepPort is requested while normalizing default :443 and www.github.com', () => {
    const env = configWith(
      [
        'ghe.example.com:8443:',
        '  user: someone',
        'ghe.default.example:443:',
        '  user: someone',
        'www.ghe.example.com:',
        '  user: someone',
        'www.github.com:443:',
        '  user: someone',
        '',
      ].join('\n'),
    );
    expect(
      [
        ...readGhConfiguredHosts(env, (m) => logs.push(m), { keepPort: true }),
      ].sort(),
    ).toEqual([
      'ghe.default.example',
      'ghe.example.com:8443',
      'github.com',
      'www.ghe.example.com',
    ]);
  });

  it('skips keys that are not hostnames', () => {
    const env = configWith(
      [
        'not a host:',
        '  user: x',
        'https://ghe.example.com:',
        '  user: x',
        'github.com:',
        '  user: x',
        '',
      ].join('\n'),
    );
    expect(read(env)).toEqual(['github.com']);
  });

  it('never returns or logs the token values', () => {
    const env = configWith(
      'github.com:\n  oauth_token: super-secret-token\n  user: private-user\n',
    );
    const hosts = read(env);
    expect(hosts).toEqual(['github.com']);
    expect(JSON.stringify(hosts)).not.toContain('super-secret-token');
    expect(logs.join('\n')).not.toContain('super-secret-token');
    expect(logs.join('\n')).not.toContain('private-user');
  });

  it('never echoes a token through a YAML parse error message', () => {
    // The yaml library quotes the offending source line in its message, and a
    // hosts.yml line carries an oauth token. Each shape below was probed to
    // throw with the token in `error.message`; the log must not carry it.
    const shapes = [
      'github.com:\n\toauth_token: super-secret-token\n',
      'github.com: super-secret-token\n  nested: bad\n',
      'github.com:\n  oauth_token: super-secret-token\n  oauth_token: super-secret-token\n',
    ];
    for (const shape of shapes) {
      logs = [];
      expect(read(configWith(shape))).toEqual([]);
      expect(logs.length).toBeGreaterThan(0);
      expect(logs.join('\n')).not.toContain('super-secret-token');
      expect(logs.join('\n')).toContain('cannot parse gh hosts');
      // Still diagnosable: the non-echoing line number survives.
      expect(logs.join('\n')).toMatch(/at line \d+/);
    }
  });

  it('never emits a token through a YAML warning either', () => {
    // The warning path bypasses both the catch and the caller's log: the
    // library hands it to process.emitWarning with the source line attached.
    // An unresolved tag on a token line parses successfully and still writes
    // the whole line to stderr.
    const { hosts, emitted } = readCapturingEmissions(
      'github.com:\n  oauth_token: !unknown super-secret-token\n',
    );
    expect(emitted).not.toContain('super-secret-token');
    // A warning does not invalidate the host names.
    expect(hosts).toEqual(['github.com']);
    expect(logs.join('\n')).not.toContain('super-secret-token');
    expect(logs.join('\n')).toContain('YAML warning');
    expect(logs.join('\n')).toMatch(/at line \d+/);
  });

  it('never emits a token when toJS stringifies a collection key', () => {
    // A third emission path: toJS() warns on its own when a mapping key is a
    // collection, embedding the key text, and leaves doc.errors/doc.warnings
    // empty — so neither log line nor any redaction runs. The library
    // truncates long keys, so assert on the token prefix, not the whole token.
    const shapes = [
      '? [oauth_token: super-secret-token]\n: {}\n',
      '? {oauth_token: super-secret-token}\n: {}\n',
      'github.com: {}\n? [oauth_token: super-secret-token]\n: {}\n',
    ];
    for (const shape of shapes) {
      logs = [];
      const { hosts, emitted } = readCapturingEmissions(shape);
      expect(emitted).not.toContain('super-secret');
      expect(logs.join('\n')).not.toContain('super-secret');
      // A normal host entry beside the collection key still enumerates.
      expect(hosts).toEqual(
        shape.startsWith('github.com') ? ['github.com'] : [],
      );
    }
  });

  it('degrades to an empty set with a log on malformed YAML', () => {
    const env = configWith('github.com: [unclosed\n');
    expect(read(env)).toEqual([]);
    expect(logs.some((l) => l.includes('cannot parse gh hosts'))).toBe(true);
  });

  it('returns an empty set for a scalar or sequence document', () => {
    expect(read(configWith('just a string'))).toEqual([]);
    expect(read(configWith('- github.com\n- ghe.example.com\n'))).toEqual([]);
    expect(logs).toEqual([]);
  });

  // POSIX-only like the FIFO case below: readRegularFile's O_NOFOLLOW is
  // undefined on Windows, so the flag is 0, the link is followed and the read
  // succeeds — the refusal this pins does not exist there.
  it.runIf(process.platform !== 'win32')(
    'degrades with a log when hosts.yml is a symlink',
    () => {
      const dir = path.join(root, 'link-config');
      mkdirSync(dir, { recursive: true });
      const target = path.join(root, 'elsewhere.yml');
      writeFileSync(target, 'github.com:\n  user: x\n', 'utf8');
      symlinkSync(target, path.join(dir, 'hosts.yml'));
      expect(read({ GH_CONFIG_DIR: dir })).toEqual([]);
      expect(logs.some((l) => l.includes('cannot read gh hosts'))).toBe(true);
    },
  );

  it.runIf(process.platform !== 'win32')(
    'does not hang when hosts.yml is a FIFO',
    () => {
      const dir = path.join(root, 'fifo-config');
      mkdirSync(dir, { recursive: true });
      execFileSync('mkfifo', [path.join(dir, 'hosts.yml')]);
      // A blocking read here would hang the refresh thread; the guarded open
      // must refuse it instead.
      expect(read({ GH_CONFIG_DIR: dir })).toEqual([]);
      expect(logs.some((l) => l.includes('cannot read gh hosts'))).toBe(true);
    },
  );
});

describe('isAllowedPrSelectorHost', () => {
  /** A cwd that is not a git repository, so only the explicit sources apply. */
  function notARepo(): string {
    const dir = path.join(root, 'not-a-repo');
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  function repoWithRemote(remote: string): string {
    const dir = path.join(root, 'checkout');
    mkdirSync(dir, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: dir });
    return dir;
  }

  it('allows github.com and www.github.com with no configuration, but refuses custom ports', async () => {
    expect(await isAllowedPrSelectorHost('github.com', notARepo(), {})).toBe(
      true,
    );
    expect(
      await isAllowedPrSelectorHost('WWW.GitHub.com:443', notARepo(), {}),
    ).toBe(true);
    expect(
      await isAllowedPrSelectorHost('www.github.com:8443', notARepo(), {}),
    ).toBe(false);
    expect(
      await isAllowedPrSelectorHost('evil@github.com', notARepo(), {}),
    ).toBe(false);
  });

  it('keeps www. distinct from apex on enterprise hosts across every trust source', async () => {
    // An apex trust entry must never authorise a www. enterprise endpoint:
    // gh api --hostname does not fold www., so GH_ENTERPRISE_TOKEN would travel
    // to an endpoint no trust source named. Symmetric in the reverse direction.
    const apexGhHost = {
      GH_HOST: 'ghe.corp.example',
      GH_ENTERPRISE_TOKEN: 'sekret',
    };
    expect(
      await isAllowedPrSelectorHost(
        'www.ghe.corp.example',
        notARepo(),
        apexGhHost,
      ),
    ).toBe(false);
    expect(
      await isAllowedPrSelectorHost('ghe.corp.example', notARepo(), apexGhHost),
    ).toBe(true);

    const wwwGhHost = {
      GH_HOST: 'www.ghe.corp.example',
      GH_ENTERPRISE_TOKEN: 'sekret',
    };
    expect(
      await isAllowedPrSelectorHost(
        'www.ghe.corp.example',
        notARepo(),
        wwwGhHost,
      ),
    ).toBe(true);
    expect(
      await isAllowedPrSelectorHost('ghe.corp.example', notARepo(), wwwGhHost),
    ).toBe(false);

    const apexHostsYml = configWith('ghe.corp.example:\n    oauth_token: x\n');
    expect(
      await isAllowedPrSelectorHost(
        'www.ghe.corp.example',
        notARepo(),
        apexHostsYml,
      ),
    ).toBe(false);

    const wwwHostsYml = configWith(
      'www.ghe.corp.example:\n    oauth_token: x\n',
    );
    expect(
      await isAllowedPrSelectorHost(
        'www.ghe.corp.example',
        notARepo(),
        wwwHostsYml,
      ),
    ).toBe(true);
    expect(
      await isAllowedPrSelectorHost(
        'ghe.corp.example',
        notARepo(),
        wwwHostsYml,
      ),
    ).toBe(false);

    const apexRemoteCwd = repoWithRemote('git@ghe.corp.example:o/r.git');
    expect(
      await isAllowedPrSelectorHost('www.ghe.corp.example', apexRemoteCwd, {}),
    ).toBe(false);
  });

  it('refuses a host no source names, fail-closed', async () => {
    // gh would send an env-supplied GH_ENTERPRISE_TOKEN to this host.
    expect(
      await isAllowedPrSelectorHost('gitea.internal', notARepo(), {
        GH_ENTERPRISE_TOKEN: 'sekret',
      }),
    ).toBe(false);
  });

  it('refuses GH_HOST values carrying userinfo credentials, fail-closed', async () => {
    // Empty GH_CONFIG_DIR isolates the test from any real ~/.config/gh/hosts.yml.
    const emptyConfigDir = path.join(root, 'empty-gh-userinfo');
    mkdirSync(emptyConfigDir, { recursive: true });
    for (const ghHost of [
      'https://user:tok@ghe.corp.example',
      'https://deploy@ghe.corp.example',
      'https://:tok@ghe.corp.example',
      'deploy:tok@ghe.corp.example',
    ]) {
      expect(
        await isAllowedPrSelectorHost(
          'ghe.corp.example',
          notARepo(),
          {
            GH_CONFIG_DIR: emptyConfigDir,
            GH_HOST: ghHost,
            GH_ENTERPRISE_TOKEN: 'x',
          },
          { allowWorkspaceRemote: false },
        ),
      ).toBe(false);
    }
    // Control: the same host without userinfo is still trusted.
    expect(
      await isAllowedPrSelectorHost(
        'ghe.corp.example',
        notARepo(),
        {
          GH_CONFIG_DIR: emptyConfigDir,
          GH_HOST: 'https://ghe.corp.example',
          GH_ENTERPRISE_TOKEN: 'x',
        },
        { allowWorkspaceRemote: false },
      ),
    ).toBe(true);
  });

  it('allows the GH_HOST override, port included', async () => {
    expect(
      await isAllowedPrSelectorHost('ghe.corp.example:8443', notARepo(), {
        GH_HOST: 'ghe.corp.example:8443',
      }),
    ).toBe(true);
    // A different port is a different endpoint, not the same host.
    expect(
      await isAllowedPrSelectorHost('ghe.corp.example:9443', notARepo(), {
        GH_HOST: 'ghe.corp.example:8443',
      }),
    ).toBe(false);
  });

  it('allows a host gh configuration lists, and refuses one it does not', async () => {
    const env = configWith('ghe.corp.example:\n    oauth_token: x\n');
    expect(
      await isAllowedPrSelectorHost('ghe.corp.example', notARepo(), env),
    ).toBe(true);
    expect(
      await isAllowedPrSelectorHost('other.example', notARepo(), env),
    ).toBe(false);
  });

  it('allows the workspace remote host even when gh lists nothing', async () => {
    const cwd = repoWithRemote('git@ghe.corp.example:o/r.git');
    expect(await isAllowedPrSelectorHost('ghe.corp.example', cwd, {})).toBe(
      true,
    );
    expect(await isAllowedPrSelectorHost('gitea.internal', cwd, {})).toBe(
      false,
    );
  });

  it('drops the workspace remote as a trust source when asked', async () => {
    // The refresh sweep acts on stored text with no request in flight: a
    // checkout whose remote names a non-GitHub host must not have gh present
    // its enterprise credential there every tick.
    const cwd = repoWithRemote('git@gitlab.example.com:o/r.git');
    expect(
      await isAllowedPrSelectorHost('gitlab.example.com', cwd, {
        GH_ENTERPRISE_TOKEN: 'sekret',
      }),
    ).toBe(true);
    expect(
      await isAllowedPrSelectorHost(
        'gitlab.example.com',
        cwd,
        { GH_ENTERPRISE_TOKEN: 'sekret' },
        { allowWorkspaceRemote: false },
      ),
    ).toBe(false);
    // The explicit sources still apply with the remote dropped.
    expect(
      await isAllowedPrSelectorHost(
        'github.com',
        cwd,
        {},
        {
          allowWorkspaceRemote: false,
        },
      ),
    ).toBe(true);
    expect(
      await isAllowedPrSelectorHost(
        'ghe.corp.example',
        cwd,
        { GH_HOST: 'ghe.corp.example' },
        { allowWorkspaceRemote: false },
      ),
    ).toBe(true);
  });
});

describe('readGhConfiguredUsers', () => {
  it('extracts normalized host -> user login without returning or logging oauth tokens', () => {
    const logs: string[] = [];
    const env = configWith(
      [
        'github.com:',
        '  user: Alice-Dev',
        '  oauth_token: gho_super_secret_token',
        'ghe.corp.example:8443:',
        '  user: corp_user',
        '  oauth_token: ghe_secret_token',
        'bad.example:',
        '  user: "not a valid login!"',
      ].join('\n'),
    );
    const users = readGhConfiguredUsers(env, (m) => logs.push(m));
    expect(users.get('github.com')).toBe('alice-dev');
    expect(users.get('ghe.corp.example')).toBe('corp_user');
    expect(users.has('bad.example')).toBe(false);
    expect(logs.join('\n')).not.toContain('gho_super_secret_token');
    expect(logs.join('\n')).not.toContain('ghe_secret_token');
  });
});
