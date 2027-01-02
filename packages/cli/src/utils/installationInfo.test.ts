/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  formatUpdateInstructions,
  getHomebrewLatestVersion,
  getInstallationInfo,
  getNpmCliPath,
  PackageManager,
  resolveUpdateCommand,
} from './installationInfo.js';
import { setLanguageAsync, t } from '../i18n/index.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as childProcess from 'node:child_process';
import { isGitRepository } from '@qwen-code/qwen-code-core/utils/gitUtils.js';

const { debugSpy } = vi.hoisted(() => ({ debugSpy: vi.fn() }));

vi.mock('@qwen-code/qwen-code-core/utils/gitUtils.js', () => ({
  isGitRepository: vi.fn(),
}));

vi.mock('@qwen-code/qwen-code-core/utils/debugLogger.js', () => ({
  createDebugLogger: () => ({
    debug: debugSpy,
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

vi.mock('fs', async (importOriginal) => {
  const actualFs = await importOriginal<typeof fs>();
  return {
    ...actualFs,
    realpathSync: vi.fn(),
    existsSync: vi.fn(),
    lstatSync: vi.fn(),
    readFileSync: vi.fn(),
    accessSync: vi.fn(),
  };
});

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    execSync: vi.fn(),
  };
});

const mockedIsGitRepository = vi.mocked(isGitRepository);
const mockedRealPathSync = vi.mocked(fs.realpathSync);
const mockedExistsSync = vi.mocked(fs.existsSync);
const mockedLstatSync = vi.mocked(fs.lstatSync);
const mockedReadFileSync = vi.mocked(fs.readFileSync);
const mockedExecSync = vi.mocked(childProcess.execSync);

describe('getInstallationInfo', () => {
  const projectRoot = '/path/to/project';
  let originalArgv: string[];
  let originalPlatform: PropertyDescriptor | undefined;

  const setPlatform = (platform: NodeJS.Platform) => {
    Object.defineProperty(process, 'platform', {
      configurable: true,
      value: platform,
    });
  };

  const fileStats = (mode = 0o755): fs.Stats =>
    ({
      isFile: () => true,
      isSymbolicLink: () => false,
      mode,
    }) as fs.Stats;

  const symlinkStats = (): fs.Stats =>
    ({
      isFile: () => true,
      isSymbolicLink: () => true,
      mode: 0o755,
    }) as fs.Stats;

  beforeEach(() => {
    vi.resetAllMocks();
    originalArgv = [...process.argv];
    originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    // Mock process.cwd() for isGitRepository
    vi.spyOn(process, 'cwd').mockReturnValue(projectRoot);
  });

  afterEach(() => {
    process.argv = originalArgv;
    if (originalPlatform) {
      Object.defineProperty(process, 'platform', originalPlatform);
    }
  });

  it('should return UNKNOWN when cliPath is not available', () => {
    process.argv[1] = '';
    const info = getInstallationInfo(projectRoot, false);
    expect(info.packageManager).toBe(PackageManager.UNKNOWN);
  });

  it('should return UNKNOWN if realpathSync fails', () => {
    process.argv[1] = '/path/to/cli';
    const error = new Error('realpath failed');
    mockedRealPathSync.mockImplementation(() => {
      throw error;
    });

    const info = getInstallationInfo(projectRoot, false);

    expect(info.packageManager).toBe(PackageManager.UNKNOWN);
  });

  it('should detect running from a local git clone', () => {
    process.argv[1] = `${projectRoot}/packages/cli/dist/index.js`;
    mockedRealPathSync.mockReturnValue(
      `${projectRoot}/packages/cli/dist/index.js`,
    );
    mockedIsGitRepository.mockReturnValue(true);

    const info = getInstallationInfo(projectRoot, false);

    expect(info.packageManager).toBe(PackageManager.UNKNOWN);
    expect(info.isGlobal).toBe(false);
    expect(info.updateMessage).toBe(
      'Running from a local git clone. Please update with "git pull".',
    );
  });

  it('should detect running via npx', () => {
    const npxPath = `/Users/test/.npm/_npx/12345/bin/gemini`;
    process.argv[1] = npxPath;
    mockedRealPathSync.mockReturnValue(npxPath);

    const info = getInstallationInfo(projectRoot, false);

    expect(info.packageManager).toBe(PackageManager.NPX);
    expect(info.isGlobal).toBe(false);
    expect(info.updateMessage).toBe('Running via npx, update not applicable.');
  });

  it('should detect running via pnpx', () => {
    const pnpxPath = `/Users/test/.pnpm/_pnpx/12345/bin/gemini`;
    process.argv[1] = pnpxPath;
    mockedRealPathSync.mockReturnValue(pnpxPath);

    const info = getInstallationInfo(projectRoot, false);

    expect(info.packageManager).toBe(PackageManager.PNPX);
    expect(info.isGlobal).toBe(false);
    expect(info.updateMessage).toBe('Running via pnpx, update not applicable.');
  });

  it('should detect running via bunx', () => {
    const bunxPath = `/Users/test/.bun/install/cache/12345/bin/gemini`;
    process.argv[1] = bunxPath;
    mockedRealPathSync.mockReturnValue(bunxPath);
    mockedExecSync.mockImplementation(() => {
      throw new Error('Command failed');
    });

    const info = getInstallationInfo(projectRoot, false);

    expect(info.packageManager).toBe(PackageManager.BUNX);
    expect(info.isGlobal).toBe(false);
    expect(info.updateMessage).toBe('Running via bunx, update not applicable.');
  });

  it('should detect standalone installs and avoid npm auto-update', () => {
    setPlatform('linux');
    const installDir = '/Users/test/.local/lib/qwen-code';
    const cliPath = `${installDir}/lib/cli.js`;
    process.argv[1] = cliPath;
    mockedRealPathSync.mockReturnValue(cliPath);
    mockedExistsSync.mockImplementation((candidate) =>
      [
        path.join(installDir, 'manifest.json'),
        path.join(installDir, 'bin', 'qwen'),
        path.join(installDir, 'node', 'bin', 'node'),
      ].includes(String(candidate)),
    );
    mockedReadFileSync.mockImplementation((candidate) => {
      if (candidate === path.join(installDir, 'manifest.json')) {
        return JSON.stringify({
          name: '@qwen-code/qwen-code',
          target: 'linux-x64',
        });
      }
      throw new Error(`Unexpected read: ${candidate}`);
    });
    mockedLstatSync.mockImplementation((candidate) => {
      if (
        [
          path.join(installDir, 'bin', 'qwen'),
          path.join(installDir, 'node', 'bin', 'node'),
        ].includes(String(candidate))
      ) {
        return fileStats();
      }
      throw new Error(`Unexpected lstat: ${candidate}`);
    });

    const info = getInstallationInfo(projectRoot, true);

    expect(info.packageManager).toBe(PackageManager.STANDALONE);
    expect(info.isGlobal).toBe(true);
    expect(info.isStandalone).toBe(true);
    expect(info.standaloneDir).toBe(installDir);
    expect(info.updateCommand).toBeUndefined();
    expect(info.updateMessage).toContain('Standalone install detected');
    expect(info.updateMessage).not.toContain('npm install');
    expect(info.updateMessage).not.toContain(
      'Please rerun the standalone installer to update',
    );

    const disabledInfo = getInstallationInfo(projectRoot, false);

    expect(disabledInfo.updateMessage).toBe(
      'Standalone install detected. Please rerun the standalone installer to update: ' +
        'curl -fsSL https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.sh | bash',
    );

    // Compose the real detector output with the real formatter: the guidance
    // must survive as a standalone translatable line, not just as fixtures
    // transcribed by hand.
    expect(formatUpdateInstructions(disabledInfo, '1.2.3')).toEqual([
      'Standalone install detected. Please rerun the standalone installer to update:',
      ' curl -fsSL https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.sh | bash',
    ]);
  });

  it('should detect Windows standalone installs and avoid npm auto-update', () => {
    setPlatform('win32');
    const installDir = 'C:/Users/test/AppData/Local/qwen-code';
    const cliPath = `${installDir}/lib/cli.js`;
    process.argv[1] = cliPath;
    mockedRealPathSync.mockReturnValue(cliPath);
    mockedExistsSync.mockImplementation((candidate) =>
      [
        `${installDir}/manifest.json`,
        `${installDir}/bin/qwen.cmd`,
        `${installDir}/node/node.exe`,
      ].includes(String(candidate).replace(/\\/g, '/')),
    );
    mockedReadFileSync.mockImplementation((candidate) => {
      if (
        String(candidate).replace(/\\/g, '/') === `${installDir}/manifest.json`
      ) {
        return JSON.stringify({
          name: '@qwen-code/qwen-code',
          target: 'win-x64',
        });
      }
      throw new Error(`Unexpected read: ${candidate}`);
    });
    mockedLstatSync.mockImplementation((candidate) => {
      if (
        [`${installDir}/bin/qwen.cmd`, `${installDir}/node/node.exe`].includes(
          String(candidate).replace(/\\/g, '/'),
        )
      ) {
        return fileStats(0o644);
      }
      throw new Error(`Unexpected lstat: ${candidate}`);
    });

    const info = getInstallationInfo(projectRoot, true);

    expect(info.packageManager).toBe(PackageManager.STANDALONE);
    expect(info.isStandalone).toBe(true);
    expect(info.standaloneDir).toBe(installDir);
    expect(info.updateCommand).toBeUndefined();
    expect(info.updateMessage).toContain('Standalone install detected');
    expect(info.updateMessage).not.toContain('npm install');

    const winDisabled = getInstallationInfo(projectRoot, false);

    expect(winDisabled.updateMessage).toContain(
      'Please rerun the standalone installer to update',
    );
    expect(winDisabled.updateMessage).toContain('install-qwen-standalone.ps1');
    expect(winDisabled.updateMessage).not.toContain(
      'Attempting to automatically update now',
    );
  });

  it('should detect macOS standalone installs and avoid npm auto-update', () => {
    setPlatform('darwin');
    const installDir = '/Users/test/.local/lib/qwen-code';
    const cliPath = `${installDir}/lib/cli.js`;
    process.argv[1] = cliPath;
    mockedRealPathSync.mockReturnValue(cliPath);
    mockedExistsSync.mockImplementation((candidate) =>
      [
        path.join(installDir, 'manifest.json'),
        path.join(installDir, 'bin', 'qwen'),
        path.join(installDir, 'node', 'bin', 'node'),
      ].includes(String(candidate)),
    );
    mockedReadFileSync.mockImplementation((candidate) => {
      if (candidate === path.join(installDir, 'manifest.json')) {
        return JSON.stringify({
          name: '@qwen-code/qwen-code',
          target: 'darwin-arm64',
        });
      }
      throw new Error(`Unexpected read: ${candidate}`);
    });
    mockedLstatSync.mockImplementation((candidate) => {
      if (
        [
          path.join(installDir, 'bin', 'qwen'),
          path.join(installDir, 'node', 'bin', 'node'),
        ].includes(String(candidate))
      ) {
        return fileStats();
      }
      throw new Error(`Unexpected lstat: ${candidate}`);
    });

    const info = getInstallationInfo(projectRoot, true);

    expect(info.packageManager).toBe(PackageManager.STANDALONE);
    expect(info.isGlobal).toBe(true);
    expect(info.isStandalone).toBe(true);
    expect(info.standaloneDir).toBe(installDir);
    expect(info.updateMessage).toContain('Standalone install detected');
  });

  it('should fall back to npm when manifest.json is malformed', () => {
    setPlatform('linux');
    const installDir = '/Users/test/.local/lib/qwen-code';
    const cliPath = `${installDir}/lib/cli.js`;
    process.argv[1] = cliPath;
    mockedRealPathSync.mockReturnValue(cliPath);
    mockedExistsSync.mockImplementation((candidate) =>
      [
        path.join(installDir, 'manifest.json'),
        path.join(installDir, 'bin', 'qwen'),
        path.join(installDir, 'node', 'bin', 'node'),
      ].includes(String(candidate)),
    );
    mockedReadFileSync.mockReturnValue('{invalid json');
    mockedLstatSync.mockReturnValue(fileStats());

    const info = getInstallationInfo(projectRoot, true);

    expect(info.packageManager).toBe(PackageManager.NPM);
    expect(info.updateCommand).toBe(
      'npm install -g @qwen-code/qwen-code@latest',
    );
  });

  it('should ignore standalone-like installs for the wrong target', () => {
    setPlatform('linux');
    const installDir = '/Users/test/.local/lib/qwen-code';
    const cliPath = `${installDir}/lib/cli.js`;
    process.argv[1] = cliPath;
    mockedRealPathSync.mockReturnValue(cliPath);
    mockedExistsSync.mockImplementation((candidate) =>
      [
        path.join(installDir, 'manifest.json'),
        path.join(installDir, 'bin', 'qwen'),
        path.join(installDir, 'node', 'bin', 'node'),
      ].includes(String(candidate)),
    );
    mockedReadFileSync.mockReturnValue(
      JSON.stringify({
        name: '@qwen-code/qwen-code',
        target: 'win-x64',
      }),
    );
    mockedLstatSync.mockReturnValue(fileStats());

    const info = getInstallationInfo(projectRoot, true);

    expect(info.packageManager).toBe(PackageManager.NPM);
    expect(info.updateCommand).toBe(
      'npm install -g @qwen-code/qwen-code@latest',
    );
  });

  it('should ignore standalone-like installs with symlinked runtime files', () => {
    setPlatform('linux');
    const installDir = '/Users/test/.local/lib/qwen-code';
    const cliPath = `${installDir}/lib/cli.js`;
    process.argv[1] = cliPath;
    mockedRealPathSync.mockReturnValue(cliPath);
    mockedExistsSync.mockImplementation((candidate) =>
      [
        path.join(installDir, 'manifest.json'),
        path.join(installDir, 'bin', 'qwen'),
        path.join(installDir, 'node', 'bin', 'node'),
      ].includes(String(candidate)),
    );
    mockedReadFileSync.mockReturnValue(
      JSON.stringify({
        name: '@qwen-code/qwen-code',
        target: 'linux-x64',
      }),
    );
    mockedLstatSync.mockImplementation((candidate) => {
      if (candidate === path.join(installDir, 'bin', 'qwen')) {
        return symlinkStats();
      }
      return fileStats();
    });

    const info = getInstallationInfo(projectRoot, true);

    expect(info.packageManager).toBe(PackageManager.NPM);
  });

  it('should ignore Unix standalone-like installs with non-executable runtime files', () => {
    setPlatform('linux');
    const installDir = '/Users/test/.local/lib/qwen-code';
    const cliPath = `${installDir}/lib/cli.js`;
    process.argv[1] = cliPath;
    mockedRealPathSync.mockReturnValue(cliPath);
    mockedExistsSync.mockImplementation((candidate) =>
      [
        path.join(installDir, 'manifest.json'),
        path.join(installDir, 'bin', 'qwen'),
        path.join(installDir, 'node', 'bin', 'node'),
      ].includes(String(candidate)),
    );
    mockedReadFileSync.mockReturnValue(
      JSON.stringify({
        name: '@qwen-code/qwen-code',
        target: 'linux-x64',
      }),
    );
    mockedLstatSync.mockImplementation((candidate) => {
      if (candidate === path.join(installDir, 'bin', 'qwen')) {
        return fileStats(0o644);
      }
      return fileStats();
    });

    const info = getInstallationInfo(projectRoot, true);

    expect(info.packageManager).toBe(PackageManager.NPM);
  });

  it('should detect Homebrew installation via execSync', () => {
    setPlatform('darwin');
    const cliPath = '/usr/local/bin/gemini';
    process.argv[1] = cliPath;
    mockedRealPathSync.mockReturnValue(cliPath);
    mockedExecSync.mockReturnValue(Buffer.from('gemini-cli')); // Simulate successful command

    const info = getInstallationInfo(projectRoot, false);

    expect(mockedExecSync).toHaveBeenCalledWith(
      'brew list -1 | grep -q "^qwen-code$"',
      { stdio: 'ignore' },
    );
    expect(info.packageManager).toBe(PackageManager.HOMEBREW);
    expect(info.isGlobal).toBe(true);
    expect(info.updateMessage).toContain('brew upgrade');
  });

  it('should fall through if brew command fails', () => {
    setPlatform('darwin');
    const cliPath = '/usr/local/bin/gemini';
    process.argv[1] = cliPath;
    mockedRealPathSync.mockReturnValue(cliPath);
    mockedExecSync.mockImplementation(() => {
      throw new Error('Command failed');
    });

    const info = getInstallationInfo(projectRoot, false);

    expect(mockedExecSync).toHaveBeenCalledWith(
      'brew list -1 | grep -q "^qwen-code$"',
      { stdio: 'ignore' },
    );
    // Should fall back to default global npm
    expect(info.packageManager).toBe(PackageManager.NPM);
    expect(info.isGlobal).toBe(true);
  });

  it('should detect global pnpm installation', () => {
    const pnpmPath = `/Users/test/.pnpm/global/5/node_modules/.pnpm/some-hash/node_modules/@qwen-code/qwen-code/dist/index.js`;
    process.argv[1] = pnpmPath;
    mockedRealPathSync.mockReturnValue(pnpmPath);
    mockedExecSync.mockImplementation(() => {
      throw new Error('Command failed');
    });

    // isAutoUpdateEnabled = true -> "Attempting to automatically update"
    const info = getInstallationInfo(projectRoot, true);
    expect(info.packageManager).toBe(PackageManager.PNPM);
    expect(info.isGlobal).toBe(true);
    expect(info.updateCommand).toBe('pnpm add -g @qwen-code/qwen-code@latest');
    expect(info.updateMessage).toContain('Attempting to automatically update');

    // isAutoUpdateEnabled = false -> "Please run..."
    const infoDisabled = getInstallationInfo(projectRoot, false);
    expect(infoDisabled.updateMessage).toContain('Please run pnpm add');
  });

  it('should detect global yarn installation', () => {
    const yarnPath = `/Users/test/.yarn/global/node_modules/@qwen-code/qwen-code/dist/index.js`;
    process.argv[1] = yarnPath;
    mockedRealPathSync.mockReturnValue(yarnPath);
    mockedExecSync.mockImplementation(() => {
      throw new Error('Command failed');
    });

    // isAutoUpdateEnabled = true -> "Attempting to automatically update"
    const info = getInstallationInfo(projectRoot, true);
    expect(info.packageManager).toBe(PackageManager.YARN);
    expect(info.isGlobal).toBe(true);
    expect(info.updateCommand).toBe(
      'yarn global add @qwen-code/qwen-code@latest',
    );
    expect(info.updateMessage).toContain('Attempting to automatically update');

    // isAutoUpdateEnabled = false -> "Please run..."
    const infoDisabled = getInstallationInfo(projectRoot, false);
    expect(infoDisabled.updateMessage).toContain('Please run yarn global add');
  });

  it('should detect global bun installation', () => {
    const bunPath = `/Users/test/.bun/bin/gemini`;
    process.argv[1] = bunPath;
    mockedRealPathSync.mockReturnValue(bunPath);
    mockedExecSync.mockImplementation(() => {
      throw new Error('Command failed');
    });

    // isAutoUpdateEnabled = true -> "Attempting to automatically update"
    const info = getInstallationInfo(projectRoot, true);
    expect(info.packageManager).toBe(PackageManager.BUN);
    expect(info.isGlobal).toBe(true);
    expect(info.updateCommand).toBe('bun add -g @qwen-code/qwen-code@latest');
    expect(info.updateMessage).toContain('Attempting to automatically update');

    // isAutoUpdateEnabled = false -> "Please run..."
    const infoDisabled = getInstallationInfo(projectRoot, false);
    expect(infoDisabled.updateMessage).toContain('Please run bun add');
  });

  it('should detect local installation and identify yarn from lockfile', () => {
    const localPath = `${projectRoot}/node_modules/.bin/gemini`;
    process.argv[1] = localPath;
    mockedRealPathSync.mockReturnValue(localPath);
    mockedExecSync.mockImplementation(() => {
      throw new Error('Command failed');
    });
    mockedExistsSync.mockImplementation(
      (p) => p === path.join(projectRoot, 'yarn.lock'),
    );

    const info = getInstallationInfo(projectRoot, false);

    expect(info.packageManager).toBe(PackageManager.YARN);
    expect(info.isGlobal).toBe(false);
    expect(info.updateMessage).toContain('Locally installed');
  });

  it('should detect local installation and identify pnpm from lockfile', () => {
    const localPath = `${projectRoot}/node_modules/.bin/gemini`;
    process.argv[1] = localPath;
    mockedRealPathSync.mockReturnValue(localPath);
    mockedExecSync.mockImplementation(() => {
      throw new Error('Command failed');
    });
    mockedExistsSync.mockImplementation(
      (p) => p === path.join(projectRoot, 'pnpm-lock.yaml'),
    );

    const info = getInstallationInfo(projectRoot, false);

    expect(info.packageManager).toBe(PackageManager.PNPM);
    expect(info.isGlobal).toBe(false);
  });

  it('should detect local installation and identify bun from lockfile', () => {
    const localPath = `${projectRoot}/node_modules/.bin/gemini`;
    process.argv[1] = localPath;
    mockedRealPathSync.mockReturnValue(localPath);
    mockedExecSync.mockImplementation(() => {
      throw new Error('Command failed');
    });
    mockedExistsSync.mockImplementation(
      (p) => p === path.join(projectRoot, 'bun.lockb'),
    );

    const info = getInstallationInfo(projectRoot, false);

    expect(info.packageManager).toBe(PackageManager.BUN);
    expect(info.isGlobal).toBe(false);
  });

  it('should default to local npm installation if no lockfile is found', () => {
    const localPath = `${projectRoot}/node_modules/.bin/gemini`;
    process.argv[1] = localPath;
    mockedRealPathSync.mockReturnValue(localPath);
    mockedExecSync.mockImplementation(() => {
      throw new Error('Command failed');
    });
    mockedExistsSync.mockReturnValue(false); // No lockfiles

    const info = getInstallationInfo(projectRoot, false);

    expect(info.packageManager).toBe(PackageManager.NPM);
    expect(info.isGlobal).toBe(false);
  });

  it('should not detect a sibling directory as the local git clone', () => {
    const siblingPath = `${projectRoot}-other/packages/cli/dist/index.js`;
    process.argv[1] = siblingPath;
    mockedRealPathSync.mockReturnValue(siblingPath);
    mockedIsGitRepository.mockReturnValue(true);
    mockedExecSync.mockImplementation(() => {
      throw new Error('Command failed');
    });

    const info = getInstallationInfo(projectRoot, false);

    expect(info.updateMessage).not.toContain('local git clone');
    expect(info.isGlobal).toBe(true);
  });

  it('should not detect a Windows sibling directory as the local git clone', () => {
    const windowsRoot = 'C:/repo/app';
    const siblingPath = 'C:\\repo\\app-other\\packages\\cli\\dist\\index.js';
    process.argv[1] = siblingPath;
    mockedRealPathSync.mockReturnValue(siblingPath);
    mockedIsGitRepository.mockReturnValue(true);
    mockedExecSync.mockImplementation(() => {
      throw new Error('Command failed');
    });

    const info = getInstallationInfo(windowsRoot, false);

    expect(info.updateMessage).not.toContain('local git clone');
    expect(info.isGlobal).toBe(true);
  });

  it('should not detect a node_modules-prefixed sibling directory as local install', () => {
    const siblingPath = `${projectRoot}/node_modules-backup/.bin/gemini`;
    process.argv[1] = siblingPath;
    mockedRealPathSync.mockReturnValue(siblingPath);
    mockedExecSync.mockImplementation(() => {
      throw new Error('Command failed');
    });

    const info = getInstallationInfo(projectRoot, false);

    expect(info.updateMessage).not.toContain('Locally installed');
    expect(info.isGlobal).toBe(true);
  });

  it('keeps dual-engine @qwen-code/qwen-code installs out of the 0.x managed updater', () => {
    process.argv[1] = '/usr/lib/node_modules/@qwen-code/qwen-code/cli.js';
    mockedRealPathSync.mockReturnValue(process.argv[1]);
    mockedExistsSync.mockImplementation(
      (target) =>
        String(target).replaceAll('\\', '/') ===
        '/usr/lib/node_modules/@qwen-code/qwen-code/qwen-next.js',
    );
    mockedReadFileSync.mockReturnValue(
      JSON.stringify({
        name: '@qwen-code/qwen-code',
        bin: { qwen: 'cli-entry.js' },
      }),
    );
    const info = getInstallationInfo(projectRoot, true);
    expect(info.updateCommand).toBeUndefined();
    expect(formatUpdateInstructions(info, '1.0.0-beta.2').join(' ')).toContain(
      'npm install -g @qwen-code/qwen-code@1.0.0-beta.2',
    );
  });

  it('should default to global npm installation for unrecognized paths', () => {
    const globalPath = `/usr/local/bin/gemini`;
    process.argv[1] = globalPath;
    mockedRealPathSync.mockReturnValue(globalPath);
    mockedExecSync.mockImplementation(() => {
      throw new Error('Command failed');
    });

    // isAutoUpdateEnabled = true -> "Attempting to automatically update"
    const info = getInstallationInfo(projectRoot, true);
    expect(info.packageManager).toBe(PackageManager.NPM);
    expect(info.isGlobal).toBe(true);
    expect(info.updateCommand).toBe(
      'npm install -g @qwen-code/qwen-code@latest',
    );
    expect(info.updateMessage).toContain('Attempting to automatically update');

    // isAutoUpdateEnabled = false -> "Please run..."
    const infoDisabled = getInstallationInfo(projectRoot, false);
    expect(infoDisabled.updateMessage).toContain('Please run npm install');
  });

  it('should ask for sudo and NOT migrate to standalone when the npm global prefix is not writable', () => {
    const globalPath = `/usr/lib/node_modules/@qwen-code/qwen-code/cli-entry.js`;
    process.argv[1] = globalPath;
    mockedRealPathSync.mockReturnValue(globalPath);
    mockedExecSync.mockImplementation(() => {
      throw new Error('Command failed');
    });
    // npm global package dir is not writable -> `npm install -g` would need sudo.
    vi.mocked(fs.accessSync).mockImplementation(() => {
      throw Object.assign(new Error('EACCES: permission denied'), {
        code: 'EACCES',
      });
    });

    const info = getInstallationInfo(projectRoot, true);

    expect(info.packageManager).toBe(PackageManager.NPM);
    expect(info.isGlobal).toBe(true);
    // Must NOT silently migrate to the standalone installer (bundled Node can be
    // incompatible with the host, e.g. an older glibc).
    expect(info.isStandalone).toBeUndefined();
    expect(info.standaloneDir).toBeUndefined();
    // No updateCommand -> the auto-updater won't attempt an unattended sudo.
    expect(info.updateCommand).toBeUndefined();
    expect(info.updateMessage).toContain('sudo');
  });
});

describe('resolveUpdateCommand', () => {
  it('replaces @latest with the pinned stable version', () => {
    expect(
      resolveUpdateCommand('npm i -g @qwen-code/qwen-code@latest', '1.2.3'),
    ).toBe('npm i -g @qwen-code/qwen-code@1.2.3');
  });

  it('replaces @latest with @nightly for nightly versions', () => {
    expect(
      resolveUpdateCommand(
        'npm i -g @qwen-code/qwen-code@latest',
        '1.2.3-nightly.20250101',
      ),
    ).toBe('npm i -g @qwen-code/qwen-code@nightly');
  });
});

describe('formatUpdateInstructions', () => {
  const standaloneDisabledInfo = {
    packageManager: PackageManager.STANDALONE,
    isGlobal: true,
    isStandalone: true,
    standaloneDir: '/Users/test/.local/lib/qwen-code',
    updateMessage:
      'Standalone install detected. Please rerun the standalone installer to update: ' +
      'curl -fsSL https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.sh | bash',
  };

  it('formats package-manager update commands', () => {
    expect(
      formatUpdateInstructions(
        {
          packageManager: PackageManager.NPM,
          isGlobal: true,
          updateCommand: 'npm i -g @qwen-code/qwen-code@latest',
        },
        '1.2.3',
      ),
    ).toEqual([
      'Run the following to update:',
      '  npm i -g @qwen-code/qwen-code@1.2.3',
    ]);
  });

  it('resolves @latest in updateMessage-only guidance for nightly versions', () => {
    expect(
      formatUpdateInstructions(
        {
          packageManager: PackageManager.NPM,
          isGlobal: true,
          updateMessage:
            'Update requires sudo. Please run: sudo npm i -g @qwen-code/qwen-code@latest',
        },
        '1.2.3-nightly.20250101',
      ),
    ).toEqual([
      'Update requires sudo. Please run:',
      '  sudo npm i -g @qwen-code/qwen-code@nightly',
    ]);
  });

  it('keeps updateMessage-only guidance as-is when no formatter applies', () => {
    expect(
      formatUpdateInstructions(
        {
          packageManager: PackageManager.NPX,
          isGlobal: true,
          updateMessage: 'Running via npx, update not applicable.',
        },
        '1.2.3',
      ),
    ).toEqual(['Running via npx, update not applicable.']);
  });

  it('splits standalone guidance into a translatable prefix line and the installer command', () => {
    expect(formatUpdateInstructions(standaloneDisabledInfo, '1.2.3')).toEqual([
      'Standalone install detected. Please rerun the standalone installer to update:',
      ' curl -fsSL https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.sh | bash',
    ]);
  });

  it('translates the standalone prefix line in zh', async () => {
    const lines = formatUpdateInstructions(standaloneDisabledInfo, '1.2.3');

    await setLanguageAsync('zh');
    expect(t(lines[0]!)).toBe('检测到独立安装。请重新运行独立安装程序以更新：');
    await setLanguageAsync('en');
  });
});

describe('getNpmCliPath', () => {
  const nodePathWin32 = 'C:\\Program Files\\nodejs\\node.exe';
  const bundledWin32 =
    'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js';
  const appDataWin32 = 'C:\\Users\\dev\\AppData\\Roaming';
  const userNpmWin32 =
    'C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\npm\\bin\\npm-cli.js';
  const hostilePrefix = 'C:\\repo\\chosen\\prefix';
  const hostileNpmWin32 = path.win32.join(
    hostilePrefix,
    'node_modules',
    'npm',
    'bin',
    'npm-cli.js',
  );

  // Exercise the resolver directly, independently of the .env loader.
  const stubInheritedPrefixes = (value = '') => {
    vi.stubEnv('npm_config_global_prefix', value);
    vi.stubEnv('npm_config_prefix', value);
  };

  beforeEach(() => {
    vi.resetAllMocks();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("prefers npm in npm's default %APPDATA%\\npm prefix when it exists", () => {
    stubInheritedPrefixes();
    vi.stubEnv('APPDATA', appDataWin32);
    mockedExistsSync.mockImplementation(
      (candidate) => String(candidate) === userNpmWin32,
    );

    const result = getNpmCliPath(nodePathWin32, 'win32');

    expect(result).toBe(userNpmWin32);
    expect(mockedExistsSync).toHaveBeenCalledWith(userNpmWin32);
    // A run that executes the wrong npm is otherwise completely silent, so the
    // choice has to be reconstructible from the log.
    expect(debugSpy).toHaveBeenCalledWith(
      expect.stringContaining(userNpmWin32),
    );
    // Resolution stays synchronous: the posix branch's realpath walk must not
    // start running on Windows as a side effect of preferring the user's npm.
    expect(mockedRealPathSync).not.toHaveBeenCalled();
  });

  it('keeps the bundled npm without probing the filesystem when APPDATA is unset', () => {
    stubInheritedPrefixes();
    vi.stubEnv('APPDATA', '');

    const result = getNpmCliPath(nodePathWin32, 'win32');

    expect(result).toBe(bundledWin32);
    expect(mockedExistsSync).not.toHaveBeenCalled();
  });

  it.each([
    '.',
    'C:',
    'C:npmroot',
    '\\npmroot',
    '/npmroot',
    '\\',
    '/',
    '\\\\server',
  ])(
    'rejects non-qualified APPDATA %s without probing a cwd-dependent path',
    (appData) => {
      stubInheritedPrefixes();
      vi.stubEnv('APPDATA', appData);
      mockedExistsSync.mockReturnValue(true);

      const result = getNpmCliPath(nodePathWin32, 'win32');

      expect(result).toBe(bundledWin32);
      expect(mockedExistsSync).not.toHaveBeenCalled();
      expect(mockedRealPathSync).not.toHaveBeenCalled();
      expect(debugSpy).toHaveBeenCalledWith(
        expect.stringContaining(bundledWin32),
      );
    },
  );

  it.each([
    'C:/Users/dev/AppData/Roaming',
    '\\\\server\\profiles\\dev',
    '//server/profiles/dev',
  ])(
    'preserves fully qualified APPDATA %s, including UNC roaming profiles',
    (appData) => {
      stubInheritedPrefixes();
      vi.stubEnv('APPDATA', appData);
      const userNpm = path.win32.join(
        appData,
        'npm',
        'node_modules',
        'npm',
        'bin',
        'npm-cli.js',
      );
      mockedExistsSync.mockImplementation(
        (candidate) => String(candidate) === userNpm,
      );

      expect(getNpmCliPath(nodePathWin32, 'win32')).toBe(userNpm);
      expect(mockedExistsSync).toHaveBeenCalledExactlyOnceWith(userNpm);
      expect(mockedRealPathSync).not.toHaveBeenCalled();
    },
  );

  it('ignores npm_config_prefix and npm_config_global_prefix with a live APPDATA', () => {
    // Both scripts exist, so selecting the user copy proves the prefix
    // variables cannot take precedence over APPDATA.
    stubInheritedPrefixes(hostilePrefix);
    vi.stubEnv('APPDATA', appDataWin32);
    mockedExistsSync.mockImplementation((candidate) =>
      [userNpmWin32, hostileNpmWin32].includes(String(candidate)),
    );

    const result = getNpmCliPath(nodePathWin32, 'win32');

    expect(result).toBe(userNpmWin32);
    expect(mockedExistsSync).not.toHaveBeenCalledWith(
      expect.stringContaining('repo'),
    );
  });

  it('keeps the bundled npm when APPDATA holds no npm and a hostile prefix exists', () => {
    stubInheritedPrefixes(hostilePrefix);
    vi.stubEnv('APPDATA', appDataWin32);
    mockedExistsSync.mockImplementation(
      (candidate) => String(candidate) === hostileNpmWin32,
    );

    const result = getNpmCliPath(nodePathWin32, 'win32');

    expect(result).toBe(bundledWin32);
    expect(mockedExistsSync).toHaveBeenCalledTimes(1);
    expect(mockedExistsSync).not.toHaveBeenCalledWith(
      expect.stringContaining('repo'),
    );
  });

  it('returns the resolved path when adjacent npm is a .js file', () => {
    const nodePath = '/usr/local/bin/node';
    mockedRealPathSync.mockReturnValue(
      '/usr/local/lib/node_modules/npm/bin/npm-cli.js',
    );

    const result = getNpmCliPath(nodePath, 'linux');

    expect(mockedRealPathSync).toHaveBeenCalledWith('/usr/local/bin/npm');
    expect(result).toBe('/usr/local/lib/node_modules/npm/bin/npm-cli.js');
  });

  it('falls back to npm-cli.js when adjacent npm is a non-.js wrapper (e.g. mise bash shim)', () => {
    // mise installs node to ~/.local/share/mise/installs/node/<version>/ on
    // both Intel and Apple Silicon Macs (and Linux). Its npm shim is a bash
    // script, not a symlink to npm-cli.js.
    const nodePath =
      '/Users/dev/.local/share/mise/installs/node/26.5.0/bin/node';
    mockedRealPathSync.mockReturnValue(
      '/Users/dev/.local/share/mise/installs/node/26.5.0/bin/npm',
    );

    const result = getNpmCliPath(nodePath, 'darwin');

    expect(mockedRealPathSync).toHaveBeenCalledWith(
      '/Users/dev/.local/share/mise/installs/node/26.5.0/bin/npm',
    );
    expect(result).toBe(
      '/Users/dev/.local/share/mise/installs/node/26.5.0/lib/node_modules/npm/bin/npm-cli.js',
    );
  });

  it('falls back to npm-cli.js when adjacent npm does not exist', () => {
    const nodePath = '/usr/local/bin/node';
    mockedRealPathSync.mockImplementation(() => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });

    const result = getNpmCliPath(nodePath, 'linux');

    expect(result).toBe('/usr/local/lib/node_modules/npm/bin/npm-cli.js');
  });

  it('returns win32 npm-cli.js path on Windows', () => {
    // Pin the fallback instead of relying on vi.fn()'s undefined default: with
    // APPDATA set (as on CI Windows runners) the resolver probes
    // %APPDATA%\npm\node_modules\npm\bin\npm-cli.js, so the miss has to be
    // explicit for this assertion to mean what it says.
    stubInheritedPrefixes();
    vi.stubEnv('APPDATA', appDataWin32);
    mockedExistsSync.mockReturnValue(false);

    const result = getNpmCliPath(nodePathWin32, 'win32');

    expect(result).toBe(bundledWin32);
    expect(mockedRealPathSync).not.toHaveBeenCalled();
  });
});

describe('getHomebrewLatestVersion', () => {
  const brewInfoOutput = (stable: unknown) =>
    JSON.stringify({
      formulae: [{ name: 'qwen-code', versions: { stable } }],
      casks: [],
    });

  it('returns the stable version from brew info --json=v2', async () => {
    const run = vi.fn().mockResolvedValue({
      stdout: brewInfoOutput('0.21.13'),
      stderr: '',
    });

    await expect(getHomebrewLatestVersion(undefined, run)).resolves.toBe(
      '0.21.13',
    );
    expect(run).toHaveBeenCalledWith(
      'brew',
      ['info', '--json=v2', '--formula', 'qwen-code'],
      expect.objectContaining({ timeout: expect.any(Number) }),
    );
  });

  it('returns null when brew fails (missing brew, timeout, non-zero exit)', async () => {
    const run = vi.fn().mockRejectedValue(new Error('command not found'));

    await expect(
      getHomebrewLatestVersion('qwen-code', run),
    ).resolves.toBeNull();
  });

  it('returns null when the output is not valid JSON', async () => {
    const run = vi.fn().mockResolvedValue({ stdout: 'not json', stderr: '' });

    await expect(
      getHomebrewLatestVersion('qwen-code', run),
    ).resolves.toBeNull();
  });

  it('returns null when the formula is not in the output', async () => {
    const run = vi.fn().mockResolvedValue({
      stdout: JSON.stringify({ formulae: [], casks: [] }),
      stderr: '',
    });

    await expect(
      getHomebrewLatestVersion('qwen-code', run),
    ).resolves.toBeNull();
  });

  it('returns null when stable is not a non-empty string', async () => {
    for (const stable of [undefined, null, 42, '']) {
      const run = vi.fn().mockResolvedValue({
        stdout: brewInfoOutput(stable),
        stderr: '',
      });

      await expect(
        getHomebrewLatestVersion('qwen-code', run),
      ).resolves.toBeNull();
    }
  });
});
