/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isolateRunnerUnits } from '../test-utils/isolate-runner-units.js';
import {
  assertRunnerDisconnected,
  checkRunnerPairing,
} from './runner-service.js';

vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  execFile: () => {
    throw new Error('User bus unavailable');
  },
}));

const unit = 'qwen-worker-runner.service';
const configPath = '/tmp/paired.json';

describe.runIf(process.platform === 'linux')('offline runner pairing', () => {
  let root: string;
  let file: string;
  let manager: string;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'runner-pairing-'));
    isolateRunnerUnits([root]);
    vi.stubEnv('XDG_CONFIG_HOME', root);
    file = path.join(root, 'systemd', 'user', unit);
    manager = path.join(root, 'manager.json');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(
      manager,
      JSON.stringify({ stateDir: root, logDir: root }),
    );
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });
  const install = (settings = 'Environment=PATH=/usr/bin:/bin') =>
    fs.writeFile(
      file,
      `[Service]\n${settings}\nExecStart=/bin/qwen worker runner start --config ${configPath} --manager-config "${manager}"\n`,
    );
  const add = (dir: string) => checkRunnerPairing('/tmp/other.json', [dir]);

  it.each([
    'BindPaths="-@host@:/tmp:rbind"',
    'BindReadOnlyPaths=/opt/tools:/usr/bin "@host@/paired.json:/tmp/paired.json"',
    'RootDirectory="@host@"',
  ])(
    'protects the actual pairing under %s without blocking other files',
    async (setting) => {
      const host = path.join(root, 'host path');
      const original = path.join(
        host,
        setting.startsWith('RootDirectory') ? 'tmp' : '',
        'paired.json',
      );
      await install(setting.replace('@host@', host));
      await expect(assertRunnerDisconnected(original)).rejects.toThrow(
        /uses this pairing/,
      );
      await expect(checkRunnerPairing(original, [], true)).rejects.toThrow(
        /uses this pairing/,
      );
      await assertRunnerDisconnected(path.join(host, 'other.json'));
      await assertRunnerDisconnected('/tmp/other.json');
    },
  );

  it('refuses dynamic bind sources but ignores remapping outside the service section', async () => {
    await install('BindPaths=%h/worker:/tmp');
    await expect(assertRunnerDisconnected('/tmp/other.json')).rejects.toThrow(
      /Cannot determine the pairing/,
    );
    await install('[Unit]\nBindPaths=%h/worker:/tmp\n[Service]');
    await assertRunnerDisconnected('/tmp/other.json');
  });

  it.each([
    ["--config '/tmp/paired.json'", '/tmp/paired.json'],
    ['--config "/tmp/paired.json"', '/tmp/paired.json'],
    ['--config " /tmp/paired.json "', '/tmp/paired.json'],
    ['--config /tmp/paired\\x20worker.json', '/tmp/paired worker.json'],
    ['--config=/tmp/paired.json', '/tmp/paired.json'],
    ...['\u00a0', '\u2028', '\ufeff', '\v', '\f'].map((space) => [
      '--config /tmp/a' + space + 'b.json',
      '/tmp/a' + space + 'b.json',
    ]),
    ['"--config=/tmp/paired worker.json"', '/tmp/paired worker.json'],
    ['--config /tmp/paired\\sworker.json', '/tmp/paired worker.json'],
    ['--config /tmp/paired\\040worker.json', '/tmp/paired worker.json'],
    ['--config /tmp/\\xc3\\xa9.json', '/tmp/é.json'],
    ['--config /tmp/\\u00e9.json', '/tmp/é.json'],
    ['--config "/tmp/with \\"quotes\\".json"', '/tmp/with "quotes".json'],
  ])(
    'recognizes the systemd argument %s on disconnect',
    async (option, config) => {
      await fs.writeFile(
        file,
        `[Service]\nExecStart=/bin/qwen worker runner start ${option} --manager-config /tmp/runner.json\n`,
      );
      await expect(assertRunnerDisconnected(config)).rejects.toThrow(
        'runner disable',
      );
      await assertRunnerDisconnected(config.slice(0, -1));
      await assertRunnerDisconnected('/tmp/runner.json');
    },
  );

  it.each([2, 4])(
    'keeps directives after %i literal trailing backslashes',
    async (count) => {
      const workspace = path.join(root, 'workspace');
      const literal = 'Environment=OTHER=value' + '\\'.repeat(count);
      await install(
        `Environment=PATH=/bin\n${literal}\nEnvironment="PATH=${workspace}/tools"`,
      );
      await expect(add(workspace)).rejects.toThrow(
        /Check the Environment directive/,
      );
      await install(`${literal}\nEnvironment="PATH=${workspace}/tools"`);
      await expect(add(workspace)).rejects.toThrow(/outside worker roots/);
      await install(`Environment=PATH=/bin\n${literal}`);
      await expect(assertRunnerDisconnected(configPath)).rejects.toThrow(
        /runner disable/,
      );
      await add(workspace);
    },
  );

  it.each([1, 3])(
    'folds a continuation after %i trailing backslashes',
    async (count) => {
      await install(
        'Environment=PATH=/bin\nDescription=value' +
          '\\'.repeat(count) +
          '\n# continued comment\nEnvironmentFile=/etc/ignored',
      );
      await add(path.join(root, 'workspace'));
      await expect(assertRunnerDisconnected(configPath)).rejects.toThrow(
        /runner disable/,
      );
    },
  );

  it.each(['user.control', 'user'])(
    'inspects XDG_CONFIG_HOME/systemd/%s',
    async (name) => {
      file = path.join(root, 'systemd', name, unit);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await install();
      await expect(assertRunnerDisconnected(configPath)).rejects.toThrow(file);
    },
  );

  it.each(['XDG_CONFIG_DIRS', 'XDG_DATA_HOME', 'XDG_DATA_DIRS'])(
    'inspects user.control below %s',
    async (key) => {
      const shared = path.join(root, 'shared');
      vi.stubEnv(key, shared);
      file = path.join(shared, 'systemd', 'user.control', unit);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await install();
      await expect(assertRunnerDisconnected(configPath)).rejects.toThrow(file);
    },
  );

  it('reserves split-usr units and system-wide control directories', async () => {
    for (const dir of [
      '/lib/systemd/user',
      '/lib/systemd/user.control',
      '/etc/systemd/user.control',
      '/run/systemd/user.control',
    ]) {
      await expect(add(dir)).rejects.toThrow(/outside worker roots/);
    }
  });

  it('isolates fixture units from existing units outside the fixture root', async () => {
    const sibling = await fs.mkdtemp(root + '-other-');
    try {
      const external = path.join(sibling, 'systemd', 'user', unit);
      await fs.mkdir(path.dirname(external), { recursive: true });
      await fs.writeFile(external, '[Service]');
      await install();
      await expect(fs.realpath(file)).resolves.toEqual(realpathSync(file));
      await expect(fs.readdir(path.dirname(file))).resolves.toContain(unit);
      await expect(fs.realpath(external)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await expect(fs.readdir(path.dirname(external))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      await fs.rm(sibling, { recursive: true, force: true });
    }
  });

  it('reserves service and environment directories before any runner installation', async () => {
    const dir = path.dirname(file);
    for (const target of [
      dir,
      path.join(dir, 'default.target.wants'),
      path.join(dir, 'x.requires'),
      path.join(root, 'environment.d', 'nested'),
      path.join(root, 'systemd', 'user.conf.d'),
      path.join(root, 'systemd', 'user.conf'),
      path.join(root, 'systemd', 'user-environment-generators'),
    ]) {
      await expect(add(target)).rejects.toThrow(/outside worker roots/);
    }
    const alias = path.join(root, 'alias');
    await fs.symlink(dir, alias);
    await expect(add(path.join(alias, 'default.target.wants'))).rejects.toThrow(
      /outside worker roots/,
    );
    await add(path.join(root, 'workspace'));
  });

  it('reserves the user manager runtime even without XDG_RUNTIME_DIR', async () => {
    vi.stubEnv('XDG_RUNTIME_DIR', undefined);
    await expect(
      add(`/run/user/${process.getuid!()}/systemd/transient`),
    ).rejects.toThrow(/outside worker roots/);
  });

  it.each(['PATH', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'NODE_OPTIONS', 'OTHER'])(
    'checks %s in env wrappers on edited units',
    async (name) => {
      const workspace = path.join(root, 'workspace');
      await fs.writeFile(
        file,
        `[Service]\nEnvironment=PATH=/usr/bin:/bin\nExecStart=/usr/bin/env "${name}=${workspace}/bin:/usr/bin" /bin/qwen worker runner start --config /tmp/paired.json --manager-config "${manager}"\n`,
      );
      await expect(add(workspace)).rejects.toThrow(
        name === 'PATH'
          ? /outside worker roots/
          : /Cannot determine the pairing/,
      );
      if (name === 'PATH') await add(path.join(root, 'elsewhere'));
    },
  );

  it.each(['relative:/usr/bin', ':', '/usr/bin:', ''])(
    'refuses non-absolute env wrapper PATH %j even with a service PATH',
    async (search) => {
      await fs.writeFile(
        file,
        `[Service]\nEnvironment=PATH=/bin\nExecStart=/usr/bin/env PATH=${search} /bin/qwen worker runner start --config /tmp/paired.json --manager-config "${manager}"\n`,
      );
      await expect(add(path.join(root, 'workspace'))).rejects.toThrow(
        /Cannot determine the pairing/,
      );
    },
  );

  it.each(['node', 'nodejs'])(
    'keeps the %s interpreter outside roots even when the CLI is elsewhere',
    async (program) => {
      const workspace = path.join(root, 'workspace');
      await fs.writeFile(
        file,
        `[Service]\nEnvironment=PATH=/usr/bin:/bin\nExecStart="${workspace}/${program}" /opt/cli.js worker runner start --config /tmp/paired.json --manager-config "${manager}"\n`,
      );
      await expect(add(workspace)).rejects.toThrow(/outside worker roots/);
      await expect(assertRunnerDisconnected(configPath)).rejects.toThrow(
        /runner disable/,
      );
      await add(path.join(root, 'other'));
    },
  );

  it.each(['Unit', 'Install'])(
    'ignores PATH outside the service section in [%s]',
    async (section) => {
      await install(`[${section}]\nEnvironment=PATH=/bin\n[Service]`);
      await expect(add(path.join(root, 'workspace'))).rejects.toThrow(
        /Set a literal absolute PATH/,
      );
      await install(
        `Environment=PATH=/usr/bin\n[${section}]\nEnvironmentFile=/etc/other\n[Service]`,
      );
      await add(path.join(root, 'workspace'));
    },
  );

  it.each([
    'HOME',
    'XDG_CONFIG_HOME',
    'XDG_CONFIG_DIRS',
    'XDG_DATA_HOME',
    'XDG_DATA_DIRS',
    'XDG_STATE_HOME',
    'XDG_CACHE_HOME',
    'XDG_RUNTIME_DIR',
    'DOCKER_CONFIG',
    'GIT_CONFIG',
    'GIT_CONFIG_GLOBAL',
    'GIT_CONFIG_SYSTEM',
    'NODE_EXTRA_CA_CERTS',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
    'GIT_SSL_CAINFO',
    'GIT_SSL_CAPATH',
    'CURL_CA_BUNDLE',
    'REQUESTS_CA_BUNDLE',
    'PIP_CERT',
    'npm_config_cafile',
    'TMPDIR',
  ])('keeps installed %s outside worker roots', async (name) => {
    const workspace = path.join(root, 'workspace');
    await install(`Environment=PATH=/usr/bin "${name}=${workspace}/settings"`);
    await expect(add(workspace)).rejects.toThrow(/outside worker roots/);
    await add(path.join(root, 'other'));
    await install(`Environment=PATH=/usr/bin "${name}=%h/settings"`);
    await expect(add(path.join(root, 'other'))).rejects.toThrow(
      /Check the Environment directive/,
    );
  });

  it.each([
    'XDG_CONFIG_DIRS',
    'XDG_DATA_DIRS',
    'SSL_CERT_DIR',
    'PYTHONPATH',
    'TOOL_SEARCH',
  ])('checks each directory in the installed %s list', async (name) => {
    const workspace = path.join(root, 'workspace');
    await install(
      `Environment=PATH=/usr/bin "${name}=/etc/xdg:${workspace}/settings"`,
    );
    await expect(add(workspace)).rejects.toThrow(/outside worker roots/);
    await add(path.join(root, 'other'));
  });

  it.each(['PassEnvironment', 'UnsetEnvironment'])(
    'rejects a first PATH assignment in %s',
    async (directive) => {
      await install(`${directive}=PATH=/usr/bin`);
      await expect(add(path.join(root, 'workspace'))).rejects.toThrow(
        `Check the ${directive} directive`,
      );
    },
  );

  it.each(['relative', '', '%h/lib'])(
    'refuses an ambiguous first directory %j before an absolute search path',
    async (first) => {
      await install(`Environment=PATH=/usr/bin TOOL_SEARCH=${first}:/opt/lib`);
      await expect(add(path.join(root, 'workspace'))).rejects.toThrow(
        'Check the Environment directive',
      );
    },
  );

  it.each(['SSL_CERT_FILE', 'MYTOOL'])(
    'checks literal colon filenames for %s',
    async (name) => {
      const certs = path.join(root, 'certs');
      await fs.mkdir(certs);
      const cert = path.join(certs, 'issuer:root.pem');
      await fs.writeFile(cert, 'fixture');
      await install(`Environment=PATH=/usr/bin "${name}=${cert}"`);
      await add(path.join(root, 'workspace'));
      await expect(add(certs)).rejects.toThrow(/outside worker roots/);
      for (const key of [
        'PATH',
        'PYTHONPATH',
        'XDG_DATA_DIRS',
        'SSL_CERT_DIR',
      ]) {
        const prefix = key === 'PATH' ? '' : 'PATH=/usr/bin ';
        await install(`Environment=${prefix}"${key}=${cert}"`);
        await expect(add(path.join(root, 'workspace'))).rejects.toThrow(
          'Check the Environment directive',
        );
      }
    },
  );

  it('protects a literal configuration path with a colon in a directory name', async () => {
    const workspace = path.join(root, 'repo:', 'work');
    await install(
      `Environment=PATH=/usr/bin "TOOL_SETTINGS=${workspace}/settings"`,
    );
    await expect(add(workspace)).rejects.toThrow(/outside worker roots/);
    await add(path.join(root, 'other'));
  });

  it('requires an explicit service search path before widening roots', async () => {
    await install('');
    await expect(add('/usr/local/bin')).rejects.toThrow(/search path.*PATH/);
    await assertRunnerDisconnected('/tmp/other.json');
  });

  it.each(['-', '+', '!', ':', '-:'])(
    'checks an absolute launcher with the %s prefix',
    async (prefix) => {
      const workspace = path.join(root, 'workspace');
      await fs.writeFile(
        file,
        `[Service]\nEnvironment=PATH=/usr/bin:/bin\nExecStart="${prefix}${workspace}/bin/qwen" worker runner start --config /tmp/paired.json --manager-config "${manager}"\n`,
      );
      await expect(add(workspace)).rejects.toThrow(/outside worker roots/);
      await add(path.join(root, 'other'));
    },
  );

  it.each([
    'node cli.js',
    '/bin/node cli.js',
    '-/bin/node -/opt/cli.js',
    './bin/qwen',
  ])('does not guess launcher paths for %s', async (launcher) => {
    await fs.writeFile(
      file,
      `[Service]\nEnvironment=PATH=/usr/bin:/bin\nWorkingDirectory=${root}\nExecStart=${launcher} worker runner start --config /tmp/paired.json --manager-config "${manager}"\n`,
    );
    await expect(add(path.join(root, 'workspace'))).rejects.toThrow(
      `Cannot determine the launcher in ${file}. Use absolute paths`,
    );
  });

  it.each(['@', '|'])(
    'rejects %s invocation syntax even when only disconnecting',
    async (prefix) => {
      await fs.writeFile(
        file,
        `[Service]\nExecStart=${prefix}/bin/qwen worker runner start --config ${configPath} --manager-config "${manager}"\n`,
      );
      await expect(assertRunnerDisconnected('/tmp/other.json')).rejects.toThrow(
        /cannot determine/i,
      );
      await expect(add(path.join(root, 'workspace'))).rejects.toThrow(
        /cannot determine/i,
      );
    },
  );

  it('allows a parked service with an ignored true command', async () => {
    await fs.writeFile(file, '[Service]\nExecStart=-/bin/true\n');
    await assertRunnerDisconnected(configPath);
    await add(path.join(root, 'workspace'));
  });

  it('protects transient units in the user runtime directory', async () => {
    const runtime = path.join(root, 'runtime');
    vi.stubEnv('XDG_RUNTIME_DIR', runtime);
    await install();
    for (const name of [
      'transient',
      'generator',
      'generator.early',
      'generator.late',
      'user.control',
    ]) {
      await expect(add(path.join(runtime, 'systemd', name))).rejects.toThrow(
        /outside worker roots/,
      );
    }
    await add(path.join(runtime, 'other'));
  });

  it('identifies the unit and directive for unterminated environment quotes', async () => {
    await install("Environment=MSG=don't ask");
    const error = await add(path.join(root, 'workspace')).catch(
      (cause: Error) => cause.message,
    );
    expect(error).toContain('executable search path');
    expect(error).toContain(file);
    expect(error).toContain('Environment');
    expect(error).not.toContain("don't ask");
  });

  it('protects unit and drop-in paths in all search directories even before they exist', async () => {
    const shared = path.join(root, 'shared');
    vi.stubEnv('XDG_CONFIG_DIRS', shared);
    await install();
    const dir = path.join(shared, 'systemd', 'user');
    for (const override of [
      dir,
      path.join(dir, unit),
      path.join(dir, unit + '.d'),
      path.join(dir, 'qwen-.service.d'),
      path.join(dir, 'qwen-worker-.service.d'),
      path.join(dir, 'service.d'),
      path.join(root, 'systemd', 'user.control'),
    ]) {
      await expect(add(override)).rejects.toThrow(/outside worker roots/);
    }
    const target = path.join(root, 'linked');
    await fs.mkdir(target);
    await fs.symlink(target, file + '.d');
    await expect(add(target)).rejects.toThrow(/outside worker roots/);
    await add(path.join(root, 'workspace'));
  });

  it.each([
    'Environment=',
    '  Environment = OTHER=v ',
    'Environment=FOO=bar\n Environment=',
  ])('checks literal PATH on edited units with %j', async (prefix) => {
    const workspace = path.join(root, '100% mine');
    await install(
      `${prefix}"PATH=/usr/bin:${workspace.replace('%', '%%')}/bin" OTHER=two`,
    );
    await expect(add(workspace)).rejects.toThrow(/outside worker roots/);
    await add(path.join(root, 'other'));
  });

  it.each([
    'Environment=',
    'Environment=OPENSSL_CONF=/etc/ssl/openssl.cnf',
    'Environment=BUN_OPTIONS=--preload=/opt/module',
    'Environment=npm_config_userconfig=/etc/npmrc',
    'Environment=LD_PRELOAD=/opt/tool.so',
    'Environment=LD_LIBRARY_PATH=/opt/lib',
    'Environment=NODE_OPTIONS=--require=/opt/module',
    'Environment=NODE_PATH=/opt/modules',
    'Environment=BASH_ENV=/opt/startup',
    'Environment=ENV=/opt/startup',
    'Environment=GIT_CONFIG_COUNT=1',
    'Environment=GIT_CONFIG_VALUE_0=/opt/tool',
    'Environment=PYTHONPATH=relative',
    'EnvironmentFile=-/etc/runner',
    'ExecSearchPath=/opt/bin',
    'BindPaths=/opt/tools:/usr/bin',
    'BindReadOnlyPaths=/opt/tools:/usr/bin',
    'RootDirectory=/opt/runner',
    'RootImage=/opt/runner.raw',
    'PrivateUsers=yes',
    'MountAPIVFS=yes',
    'MountImages=/opt/runner.raw:/opt',
    'TemporaryFileSystem=/usr',
    'ExtensionImages=/opt/tools.raw',
    'ExtensionDirectories=/opt/tools',
    'PassEnvironment=LANG PATH',
    'PassEnvironment=HOME',
    'PassEnvironment=NODE_EXTRA_CA_CERTS',
    'UnsetEnvironment=SSL_CERT_FILE=/etc/ca.pem',
    'UnsetEnvironment=PATH',
    'UnsetEnvironment=PATH=/opt/tools',
    'UnsetEnvironment=DOCKER_CONFIG=/opt/docker',
  ])('refuses %s even alongside a valid PATH', async (setting) => {
    await install(`Environment=PATH=/usr/bin:/bin\n${setting}`);
    await expect(add(path.join(root, 'workspace'))).rejects.toThrow(
      `Check the ${setting.split('=', 1)[0]} directive`,
    );
    await assertRunnerDisconnected('/tmp/other.json');
  });

  it('checks absolute paths for tool-specific variables without blocking ordinary values', async () => {
    const workspace = path.join(root, 'workspace');
    await install(
      `Environment=PATH=/usr/bin OTHER=v "TOOL_SETTINGS=${workspace}/settings"`,
    );
    await expect(add(workspace)).rejects.toThrow(/outside worker roots/);
    await add(path.join(root, 'other'));
  });

  it('allows unrelated manager variables alongside a literal PATH', async () => {
    await install(
      'Environment=PATH=/usr/bin:/bin HTTPS_PROXY=https://proxy.example:8443 LANG=en_US.UTF-8\nPassEnvironment=LANG\nUnsetEnvironment=DEBUG',
    );
    await add(path.join(root, 'workspace'));
  });

  it.each([
    'Environment=PATH=%h/bin',
    'Environment=PATH=/opt/%u/bin',
    'Environment=PATH=relative:/usr/bin',
    'Environment=PATH=/bin:',
    'Environment=PATH=/bin PATH=/usr/bin',
    'Environment=PATH=/bin\nEnvironment=PATH=/usr/bin',
  ])('does not infer an installed PATH from %s', async (setting) => {
    await install(setting);
    await expect(add(path.join(root, 'workspace'))).rejects.toThrow(
      'Check the Environment directive',
    );
    await assertRunnerDisconnected('/tmp/other.json');
  });

  it('preserves a pairing selected by a local drop-in even without a user bus', async () => {
    await install();
    const override = `${file}.d/10-config.conf`;
    await fs.mkdir(`${file}.d`);
    const config = '/tmp/second.json';
    const contents = `[Service]\nExecStart=\nExecStart=/bin/qwen worker runner start --config ${config}\n`;
    await fs.writeFile(override, contents);
    await expect(assertRunnerDisconnected(config)).rejects.toThrow(/drop-in/);
    expect(await fs.readFile(override, 'utf8')).toBe(contents);
    await fs.rename(override, `${override}.bak`);
    await assertRunnerDisconnected(config);
    await fs.rename(`${override}.bak`, override);
    await fs.unlink(file);
    await expect(assertRunnerDisconnected(config)).rejects.toThrow(/drop-in/);
  });

  it.each(['qwen-.service.d', 'qwen-worker-.service.d', 'service.d'])(
    'protects a pairing overridden by %s while offline',
    async (name) => {
      await install();
      const dir = path.join(path.dirname(file), name);
      await fs.mkdir(dir);
      const config = '/tmp/second.json';
      await fs.writeFile(
        path.join(dir, '10-config.conf'),
        '[Service]\nExecStart=\nExecStart=/bin/qwen worker runner start --config ' +
          config +
          '\n',
      );
      await expect(assertRunnerDisconnected(config)).rejects.toThrow(/drop-in/);
      await fs.writeFile(file, '');
      await expect(checkRunnerPairing(config, [root])).rejects.toThrow(
        /drop-in/,
      );
    },
  );

  it.each(['.config', '.local/share'])(
    'checks the login home %s even when HOME and XDG settings diverge offline',
    async (subdir) => {
      const login = path.join(root, 'login');
      vi.spyOn(os, 'userInfo').mockReturnValue({
        ...os.userInfo(),
        homedir: login,
      });
      vi.stubEnv('HOME', path.join(root, 'redirected'));
      vi.stubEnv('XDG_DATA_HOME', path.join(root, 'data'));
      const dir = path.join(login, subdir, 'systemd', 'user');
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(
        path.join(dir, unit),
        '[Service]\nExecStart=/bin/qwen worker runner start --config /tmp/paired.json\n',
      );
      await expect(
        assertRunnerDisconnected('/tmp/paired.json'),
      ).rejects.toThrow(/runner disable/);
      await assertRunnerDisconnected('/tmp/other.json');
    },
  );

  it('skips a different, inaccessible pairing without ignoring a direct match', async () => {
    await install();
    const realpath = realpathSync.native;
    vi.spyOn(realpathSync, 'native').mockImplementation((value) => {
      if (value === configPath)
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      return realpath(value);
    });
    await assertRunnerDisconnected('/tmp/other.json');
    await expect(assertRunnerDisconnected(configPath)).rejects.toThrow(
      /runner disable/,
    );
  });

  it('does not need a login home for an explicit configuration directory', async () => {
    await install();
    const userInfo = vi.spyOn(os, 'userInfo').mockImplementation(() => {
      throw new Error('uv_os_get_passwd returned ENOENT');
    });
    await assertRunnerDisconnected('/tmp/unrelated.json');
    expect(userInfo).toHaveBeenCalled();
    await fs.writeFile(
      file,
      '[Service]\nExecStart=/bin/qwen worker runner start --manager-config /tmp/runner.json\n',
    );
    await expect(assertRunnerDisconnected('/tmp/worker.json')).rejects.toThrow(
      /cannot determine the pairing.*stop and remove/i,
    );
  });

  it.each(['EACCES', 'EPERM'])(
    'skips a non-traversable inherited unit directory (%s)',
    async (code) => {
      const blocked = path.join(root, 'foreign');
      vi.stubEnv('XDG_CONFIG_DIRS', blocked);
      const failure = Object.assign(new Error('unreachable'), { code });
      const native = realpathSync.native;
      vi.spyOn(realpathSync, 'native').mockImplementation((file) => {
        if (
          String(file).startsWith(
            path.join(blocked, 'systemd', 'user') + path.sep,
          )
        )
          throw failure;
        return native(file);
      });
      const { realpath, readdir, lstat } = fs;
      const check = (file: unknown) => {
        if (String(file).startsWith(blocked)) throw failure;
      };
      vi.spyOn(fs, 'lstat').mockImplementation(async (file, options) => {
        check(file);
        return lstat(file, options);
      });
      vi.spyOn(fs, 'realpath').mockImplementation(async (file, options) => {
        check(file);
        return realpath(file, options);
      });
      vi.spyOn(fs, 'readdir').mockImplementation(async (file, options) => {
        check(file);
        return readdir(file, options);
      });
      await assertRunnerDisconnected('/tmp/other.json');
      await expect(add(path.join(blocked, 'systemd', 'user'))).rejects.toThrow(
        /outside worker roots/,
      );
      await add(path.join(root, 'workspace'));
    },
  );

  it.each(['user', 'shared'])(
    'refuses a %s drop-in that overrides a shared unit while offline',
    async (location) => {
      const shared = path.join(root, 'shared');
      vi.stubEnv('XDG_CONFIG_DIRS', shared);
      const dir = path.join(shared, 'systemd', 'user');
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(
        path.join(dir, unit),
        '[Service]\nExecStart=/bin/true\n',
      );
      const override =
        (location === 'user' ? file : path.join(dir, unit)) + '.d';
      await fs.mkdir(override, { recursive: true });
      await fs.writeFile(
        path.join(override, 'override.conf'),
        '[Service]\nExecStart=/bin/qwen worker runner start --config /tmp/other.json\n',
      );
      await expect(assertRunnerDisconnected('/tmp/other.json')).rejects.toThrow(
        /drop-in/,
      );
    },
  );
});
