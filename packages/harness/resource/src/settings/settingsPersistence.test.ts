/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  actualFs: undefined as typeof import('node:fs') | undefined,
  writeFileSync: vi.fn(),
  fsyncSync: vi.fn(),
  closeSync: vi.fn(),
  renameSync: vi.fn(),
  lstatSync: vi.fn(),
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  mocks.actualFs = actual;
  return {
    ...actual,
    writeFileSync: mocks.writeFileSync,
    fsyncSync: mocks.fsyncSync,
    closeSync: mocks.closeSync,
    renameSync: mocks.renameSync,
    lstatSync: mocks.lstatSync,
  };
});
import { SettingsFileSource } from './settingsFileSource.js';
import { mutateSettingsFile } from './settingsPersistence.js';

function resetFsMocks(): void {
  const actual = mocks.actualFs!;
  mocks.writeFileSync
    .mockReset()
    .mockImplementation((...args) =>
      Reflect.apply(actual.writeFileSync, actual, args),
    );
  mocks.fsyncSync
    .mockReset()
    .mockImplementation((...args) =>
      Reflect.apply(actual.fsyncSync, actual, args),
    );
  mocks.closeSync
    .mockReset()
    .mockImplementation((...args) =>
      Reflect.apply(actual.closeSync, actual, args),
    );
  mocks.renameSync
    .mockReset()
    .mockImplementation((...args) =>
      Reflect.apply(actual.renameSync, actual, args),
    );
  mocks.lstatSync
    .mockReset()
    .mockImplementation((...args) =>
      Reflect.apply(actual.lstatSync, actual, args),
    );
}

describe('settings persistence', () => {
  let tempDir: string;
  let settingsPath: string;

  beforeEach(() => {
    resetFsMocks();
    tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'resource-settings-write-'),
    );
    settingsPath = path.join(tempDir, 'settings.json');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it.skipIf(process.platform === 'win32')(
    'shares the ordinary write lock across a settings symlink and its target',
    () => {
      fs.writeFileSync(settingsPath, '{}');
      const alias = path.join(tempDir, 'alias.json');
      fs.symlinkSync(settingsPath, alias);
      const result = mutateSettingsFile(alias, (latest) => {
        expect(() => mutateSettingsFile(settingsPath, () => true)).toThrow(
          'Reentrant',
        );
        latest['throughAlias'] = true;
        return true;
      });
      expect(result.changed).toBe(true);
      expect(fs.lstatSync(alias).isSymbolicLink()).toBe(true);
      expect(JSON.parse(fs.readFileSync(settingsPath, 'utf8'))).toEqual({
        throughAlias: true,
      });
    },
  );

  it('invalidates a cached source when a mutation cannot parse the file', () => {
    fs.writeFileSync(settingsPath, '{"value":1}\n');
    const source = new SettingsFileSource(settingsPath);
    expect(source.read()).toContain('"value":1');
    mocks.actualFs!.writeFileSync(settingsPath, '{ invalid');

    expect(() => mutateSettingsFile(settingsPath, () => false)).toThrow(
      'invalid JSON',
    );
    expect(source.read()).toBe('{ invalid');
  });

  it('preserves a relative symlink while updating its target', () => {
    const targetDir = path.join(tempDir, 'target');
    fs.mkdirSync(targetDir);
    const targetPath = path.join(targetDir, 'actual.json');
    fs.writeFileSync(targetPath, '{"value":1}\n');
    fs.symlinkSync(path.join('target', 'actual.json'), settingsPath);

    mutateSettingsFile(
      settingsPath,
      (latest) => {
        latest['value'] = 2;
        return true;
      },
      { writeRoot: tempDir },
    );

    expect(fs.lstatSync(settingsPath).isSymbolicLink()).toBe(true);
    expect(JSON.parse(fs.readFileSync(targetPath, 'utf8'))).toEqual({
      value: 2,
    });
  });

  it('checks the scope of each directory link before a settings write', () => {
    const project = path.join(tempDir, 'project');
    const shared = path.join(project, 'shared');
    const sibling = path.join(tempDir, 'project-sibling');
    fs.mkdirSync(shared, { recursive: true });
    fs.mkdirSync(sibling);
    const alias = path.join(project, 'config');
    const intermediate = path.join(project, 'intermediate');
    fs.symlinkSync(intermediate, alias, 'junction');
    fs.symlinkSync(sibling, intermediate, 'junction');

    const change = vi.fn(() => true);
    const logicalPath = path.join(alias, 'settings.json');
    expect(() =>
      mutateSettingsFile(logicalPath, change, { writeRoot: project }),
    ).toThrow('outside its write scope');
    expect(change).not.toHaveBeenCalled();
    expect(fs.readdirSync(sibling)).toEqual([]);

    fs.rmSync(intermediate);
    fs.symlinkSync(shared, intermediate, 'junction');
    const result = mutateSettingsFile(
      logicalPath,
      (latest) => {
        latest['value'] = 1;
        return true;
      },
      { writeRoot: project },
    );
    expect(result.changed).toBe(true);
    expect(fs.lstatSync(alias).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(intermediate).isSymbolicLink()).toBe(true);
    expect(
      JSON.parse(fs.readFileSync(path.join(shared, 'settings.json'), 'utf8')),
    ).toEqual({ value: 1 });
  });

  it('aborts a scoped write when an existing destination is replaced during the transaction', () => {
    fs.writeFileSync(settingsPath, '{"value":1}');
    const moved = path.join(tempDir, 'previous.json');
    expect(() =>
      mutateSettingsFile(
        settingsPath,
        () => {
          fs.renameSync(settingsPath, moved);
          fs.writeFileSync(settingsPath, '{"value":2}');
          return true;
        },
        { writeRoot: tempDir },
      ),
    ).toThrow('target changed');

    expect(fs.readFileSync(moved, 'utf8')).toBe('{"value":1}');
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe('{"value":2}');
    expect(fs.readdirSync(tempDir).sort()).toEqual([
      'previous.json',
      'settings.json',
    ]);
  });

  it('leaves a replacement parent directory and its lock untouched', () => {
    const parent = path.join(tempDir, 'config');
    const previousParent = path.join(tempDir, 'previous-config');
    const configFile = path.join(parent, 'settings.json');
    fs.mkdirSync(parent);
    fs.writeFileSync(configFile, '{"value":1}');

    expect(() =>
      mutateSettingsFile(
        configFile,
        () => {
          fs.renameSync(parent, previousParent);
          fs.mkdirSync(parent);
          fs.writeFileSync(configFile, '{"value":2}');
          fs.mkdirSync(`${configFile}.lock`);
          return true;
        },
        { writeRoot: tempDir },
      ),
    ).toThrow('target changed');
    expect(fs.statSync(`${configFile}.lock`).isDirectory()).toBe(true);
    expect(fs.readFileSync(configFile, 'utf8')).toBe('{"value":2}');
    expect(fs.readFileSync(path.join(previousParent, 'settings.json'), 'utf8')).toBe(
      '{"value":1}',
    );
  });

  it.each([
    ['flush', 'fsyncSync'],
    ['close', 'closeSync'],
  ] as const)(
    'leaves the original intact when atomic %s fails',
    (_stage, method) => {
      const original = '{ "value": 1 }\n';
      fs.writeFileSync(settingsPath, original);
      if (method === 'closeSync') {
        // The first close releases the verified reader, before writing the temp file.
        mocks.closeSync.mockImplementationOnce((descriptor) =>
          mocks.actualFs!.closeSync(descriptor),
        );
      }
      mocks[method].mockImplementationOnce(() => {
        throw Object.assign(new Error(`${method} failed`), { code: 'EIO' });
      });

      expect(() =>
        mutateSettingsFile(settingsPath, (latest) => {
          latest['value'] = 2;
          return true;
        }),
      ).toThrow();
      expect(fs.readFileSync(settingsPath, 'utf8')).toBe(original);
      expect(fs.readdirSync(tempDir)).toEqual(['settings.json']);
    },
  );

  it('skips a colliding Windows temp candidate and retries rename errors', () => {
    fs.writeFileSync(settingsPath, '{}\n');
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    let tempChecks = 0;
    mocks.lstatSync.mockImplementation((candidate, ...args) => {
      if (String(candidate).includes('.tmp.')) {
        tempChecks += 1;
        if (tempChecks === 1) return fs.statSync(settingsPath);
      }
      return Reflect.apply(mocks.actualFs!.lstatSync, mocks.actualFs, [
        candidate,
        ...args,
      ]);
    });
    let renameAttempts = 0;
    mocks.renameSync.mockImplementation((source, destination) => {
      renameAttempts += 1;
      if (renameAttempts < 3) {
        throw Object.assign(new Error('file busy'), { code: 'EPERM' });
      }
      mocks.actualFs!.renameSync(source, destination);
    });

    mutateSettingsFile(settingsPath, (latest) => {
      latest['windows'] = true;
      return true;
    });

    expect(tempChecks).toBeGreaterThanOrEqual(2);
    expect(renameAttempts).toBe(3);
  });

  it('keeps the original after Windows rename retries are exhausted', () => {
    const original = '{ "value": 1 }\n';
    fs.writeFileSync(settingsPath, original);
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    mocks.renameSync.mockImplementation(() => {
      throw Object.assign(new Error('file busy'), { code: 'EBUSY' });
    });

    expect(() =>
      mutateSettingsFile(settingsPath, (latest) => {
        latest['value'] = 2;
        return true;
      }),
    ).toThrow();
    expect(mocks.renameSync).toHaveBeenCalledTimes(4);
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(original);
  });

  it('retries a Windows EACCES rename error', () => {
    fs.writeFileSync(settingsPath, '{}\n');
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    mocks.renameSync
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('file busy'), { code: 'EACCES' });
      })
      .mockImplementation((...args) =>
        Reflect.apply(mocks.actualFs!.renameSync, mocks.actualFs, args),
      );

    expect(
      mutateSettingsFile(settingsPath, (latest) => {
        latest['windows'] = true;
        return true;
      }).changed,
    ).toBe(true);
    expect(mocks.renameSync).toHaveBeenCalledTimes(2);
  });

  it('stops a Windows rename retry when the file has changed', () => {
    fs.writeFileSync(settingsPath, '{"value":1}');
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const externalEdit = '{"value":"external edit"}';
    mocks.renameSync.mockImplementationOnce(() => {
      fs.writeFileSync(settingsPath, externalEdit);
      throw Object.assign(new Error('file busy'), { code: 'EBUSY' });
    });

    expect(() =>
      mutateSettingsFile(settingsPath, () => true, { writeRoot: tempDir }),
    ).toThrow('target changed');
    expect(mocks.renameSync).toHaveBeenCalledOnce();
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(externalEdit);
    expect(fs.readdirSync(tempDir)).toEqual(['settings.json']);
  });
});
