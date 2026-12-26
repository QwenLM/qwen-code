/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsSync from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BUNDLED_SKILLS_MANIFEST_FILENAME,
  BUNDLED_SKILLS_MANIFEST_VERSION,
  bindSkillBodyErrorHandler,
  cloneSkillConfig,
  ensureSkillBodyLoaded,
  extractSkillBody,
  materializeBundledSkillFromManifest,
  parseBundledSkillsManifest,
  type BundledSkillManifestEntry,
  type BundledSkillsManifest,
} from './bundled-skills-manifest.js';
import { HookType } from '../hooks/types.js';
import { SkillError, SkillErrorCode, type SkillConfig } from './types.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { sessionIdContext } from '../utils/sessionIdContext.js';

const spies = vi.hoisted(() => ({
  readFile: vi.fn(),
  readdir: vi.fn(),
  access: vi.fn(),
  parseYaml: vi.fn(),
  debugWarn: vi.fn(),
  realReadFile: undefined as typeof import('fs/promises').readFile | undefined,
  realReaddir: undefined as typeof import('fs/promises').readdir | undefined,
  realAccess: undefined as typeof import('fs/promises').access | undefined,
  realParseYaml: undefined as
    | typeof import('../utils/yaml-parser.js').parse
    | undefined,
}));

const readFileSpy = spies.readFile;
const readdirSpy = spies.readdir;
const parseYamlSpy = spies.parseYaml;

function hasUnloadedSkillBody(skill: SkillConfig): boolean {
  return (
    typeof Object.getOwnPropertyDescriptor(skill, 'body')?.get === 'function'
  );
}

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  spies.realReadFile = actual.readFile;
  spies.realReaddir = actual.readdir;
  spies.realAccess = actual.access;
  spies.readFile.mockImplementation(actual.readFile);
  spies.readdir.mockImplementation(actual.readdir);
  spies.access.mockImplementation(actual.access);
  return {
    ...actual,
    default: actual,
    readFile: spies.readFile,
    readdir: spies.readdir,
    access: spies.access,
  };
});

vi.mock('../utils/yaml-parser.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/yaml-parser.js')>();
  spies.realParseYaml = actual.parse;
  spies.parseYaml.mockImplementation(actual.parse);
  return {
    ...actual,
    parse: spies.parseYaml,
  };
});

vi.mock('../utils/debugLogger.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/debugLogger.js')>();
  return {
    ...actual,
    createDebugLogger: (tag?: string) => {
      const logger = actual.createDebugLogger(tag);
      return {
        ...logger,
        warn: (...args: unknown[]) => {
          spies.debugWarn(tag, ...args);
        },
      };
    },
  };
});

function resetSpies(): void {
  spies.readFile.mockReset();
  spies.readdir.mockReset();
  spies.access.mockReset();
  spies.parseYaml.mockReset();
  spies.debugWarn.mockReset();
  spies.readFile.mockImplementation(spies.realReadFile!);
  spies.readdir.mockImplementation(spies.realReaddir!);
  spies.access.mockImplementation(spies.realAccess!);
  spies.parseYaml.mockImplementation(spies.realParseYaml!);
}

const { SkillManager } = await import('./skill-manager.js');

const REAL_BUNDLED_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'bundled',
);

function setBundledDir(
  manager: InstanceType<typeof SkillManager>,
  dir: string,
): void {
  (manager as unknown as { bundledSkillsDir: string }).bundledSkillsDir = dir;
}

function writeSkill(dir: string, name: string, content: string): string {
  const skillDir = path.join(dir, name);
  fsSync.mkdirSync(skillDir, { recursive: true });
  const filePath = path.join(skillDir, 'SKILL.md');
  fsSync.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

function makeManifest(
  skills: BundledSkillManifestEntry[],
  parseErrors: BundledSkillsManifest['parseErrors'] = [],
): BundledSkillsManifest {
  return {
    version: BUNDLED_SKILLS_MANIFEST_VERSION,
    skills,
    parseErrors,
  };
}

function writeManifestForDir(
  dir: string,
  helperManager: InstanceType<typeof SkillManager>,
): BundledSkillsManifest {
  const skills: BundledSkillManifestEntry[] = [];
  const parseErrors: BundledSkillsManifest['parseErrors'] = [];
  const entries = fsSync
    .readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const skillFile = path.join(dir, entry.name, 'SKILL.md');
    if (!fsSync.existsSync(skillFile)) continue;
    try {
      const parsed = helperManager.parseSkillContent(
        fsSync.readFileSync(skillFile, 'utf8'),
        skillFile,
        'bundled',
      );
      skills.push({
        dirName: entry.name,
        relativeFilePath: `${entry.name}/SKILL.md`,
        name: parsed.name,
        description: parsed.description,
        ...(parsed.allowedTools !== undefined
          ? { allowedTools: parsed.allowedTools }
          : {}),
        ...(parsed.mcpServers !== undefined
          ? { mcpServers: parsed.mcpServers }
          : {}),
        ...(parsed.model !== undefined ? { model: parsed.model } : {}),
        ...(parsed.hooks !== undefined ? { hooks: parsed.hooks } : {}),
        ...(parsed.userInvocable !== undefined
          ? { userInvocable: parsed.userInvocable }
          : {}),
        ...(parsed.disableModelInvocation !== undefined
          ? { disableModelInvocation: parsed.disableModelInvocation }
          : {}),
        ...(parsed.argumentHint !== undefined
          ? { argumentHint: parsed.argumentHint }
          : {}),
        ...(parsed.whenToUse !== undefined
          ? { whenToUse: parsed.whenToUse }
          : {}),
        ...(parsed.paths !== undefined ? { paths: parsed.paths } : {}),
        ...(parsed.priority !== undefined ? { priority: parsed.priority } : {}),
        ...(parsed.body.trim() === ''
          ? { warnings: ['Skill body is empty'] }
          : {}),
      });
    } catch (error) {
      parseErrors.push({
        relativeFilePath: `${entry.name}/SKILL.md`,
        message: error instanceof Error ? error.message : 'Unknown error',
        code:
          error instanceof SkillError ? error.code : SkillErrorCode.PARSE_ERROR,
      });
    }
  }

  const manifest = makeManifest(skills, parseErrors);
  fsSync.writeFileSync(
    path.join(dir, BUNDLED_SKILLS_MANIFEST_FILENAME),
    `${JSON.stringify(manifest)}\n`,
    'utf8',
  );
  return manifest;
}

describe('bundled-skills-manifest unit helpers', () => {
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = fsSync.mkdtempSync(path.join(os.tmpdir(), 'bundled-manifest-'));
    resetSpies();
  });

  afterEach(() => {
    fsSync.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('extracts trimmed body across LF, CRLF, CR, and UTF-8 BOM without YAML parsing', () => {
    expect(
      extractSkillBody('---\nname: a\ndescription: b\n---\n\nHello\nworld\n'),
    ).toBe('Hello\nworld');
    expect(
      extractSkillBody(
        '\uFEFF---\r\nname: a\r\ndescription: b\r\n---\r\nLine 1\r\nLine 2\r\n',
      ),
    ).toBe('Line 1\nLine 2');
    expect(
      extractSkillBody('---\rname: a\rdescription: b\r---\rOld Mac\r'),
    ).toBe('Old Mac');
    expect(extractSkillBody('---\nname: a\ndescription: b\n---')).toBe('');
    expect(() => extractSkillBody('no frontmatter')).toThrow(
      /missing YAML frontmatter/,
    );
    expect(parseYamlSpy).not.toHaveBeenCalled();
  });

  it('validates well-formed manifests and rejects corrupt or unsafe payloads', () => {
    const valid = makeManifest(
      [
        {
          dirName: 'alpha',
          relativeFilePath: 'alpha/SKILL.md',
          name: 'alpha',
          description: 'Alpha skill',
          allowedTools: ['read_file'],
          mcpServers: ['jira', 'confluence'],
          model: 'fast',
          hooks: {
            PreToolUse: [
              {
                matcher: 'read_file',
                hooks: [
                  {
                    type: HookType.Command,
                    command: 'echo',
                    args: ['ok'],
                    onFailure: 'continue',
                    once: true,
                  },
                  {
                    type: HookType.Http,
                    url: 'https://example.test/hook',
                    headers: { 'x-test': '1' },
                    onFailure: 'block',
                  },
                ],
              },
            ],
          },
          userInvocable: false,
          disableModelInvocation: true,
          argumentHint: '<arg>',
          whenToUse: 'When testing',
          paths: ['src/**/*.ts'],
          priority: 10,
          warnings: ['Skill body is empty'],
        },
      ],
      [
        {
          relativeFilePath: 'broken/SKILL.md',
          message: 'Failed to parse skill file: Missing "name" in frontmatter',
          code: SkillErrorCode.PARSE_ERROR,
        },
      ],
    );

    expect(parseBundledSkillsManifest(JSON.stringify(valid))).toEqual(valid);

    const withHook = (hooks: Record<string, unknown>) =>
      makeManifest([
        {
          dirName: 'alpha',
          relativeFilePath: 'alpha/SKILL.md',
          name: 'alpha',
          description: 'invalid hook',
          hooks: hooks as unknown as BundledSkillManifestEntry['hooks'],
        },
      ]);
    const withEntry = (
      overrides: Partial<BundledSkillManifestEntry>,
    ): BundledSkillsManifest =>
      makeManifest([
        {
          dirName: 'alpha',
          relativeFilePath: 'alpha/SKILL.md',
          name: 'alpha',
          description: 'invalid entry',
          ...overrides,
        },
      ]);

    const invalidPayloads: unknown[] = [
      null,
      [],
      { version: 999, skills: [], parseErrors: [] },
      { version: 1, skills: 'nope', parseErrors: [] },
      { version: 1, skills: [], parseErrors: 'nope' },
      makeManifest([
        {
          dirName: '../escape',
          relativeFilePath: '../escape/SKILL.md',
          name: 'escape',
          description: 'bad path',
        },
      ]),
      makeManifest([
        {
          dirName: '.',
          relativeFilePath: './SKILL.md',
          name: 'dot',
          description: 'dot dir',
        },
      ]),
      makeManifest([
        {
          dirName: '..',
          relativeFilePath: '../SKILL.md',
          name: 'dotdot',
          description: 'dotdot dir',
        },
      ]),
      makeManifest([
        {
          dirName: 'alpha',
          relativeFilePath: 'beta/SKILL.md',
          name: 'alpha',
          description: 'mismatched relative path',
        },
      ]),
      makeManifest([
        {
          dirName: 'alpha',
          relativeFilePath: 'alpha/SKILL.md',
          name: 'bad <name>',
          description: 'invalid skill name',
        },
      ]),
      makeManifest([
        {
          dirName: 'alpha',
          relativeFilePath: 'alpha/SKILL.md',
          name: 'alpha',
          description: 'inherit model is rejected',
          model: 'inherit',
        },
      ]),
      makeManifest([
        {
          dirName: 'alpha',
          relativeFilePath: 'alpha/SKILL.md',
          name: 'alpha',
          description: 'escape glob',
          paths: ['../outside/**'],
        },
      ]),
      makeManifest([
        {
          dirName: 'alpha',
          relativeFilePath: 'alpha/SKILL.md',
          name: 'alpha',
          description: 'bad hook event',
          hooks: {
            NotARealEvent: [
              { hooks: [{ type: 'command', command: 'echo hi' }] },
            ],
          } as unknown as BundledSkillManifestEntry['hooks'],
        },
      ]),
      makeManifest([
        {
          dirName: 'alpha',
          relativeFilePath: 'alpha/SKILL.md',
          name: 'alpha',
          description: 'invalid onFailure value',
          hooks: {
            PreToolUse: [
              {
                hooks: [
                  {
                    type: HookType.Command,
                    command: 'echo hi',
                    onFailure: 'ignore',
                  },
                ],
              },
            ],
          } as unknown as BundledSkillManifestEntry['hooks'],
        },
      ]),
      makeManifest([
        {
          dirName: 'alpha',
          relativeFilePath: 'alpha/SKILL.md',
          name: 'alpha',
          description: 'first',
        },
        {
          dirName: 'alpha',
          relativeFilePath: 'alpha/SKILL.md',
          name: 'alpha-dup',
          description: 'duplicate dirName',
        },
      ]),
      makeManifest(
        [],
        [
          {
            relativeFilePath: '../escape/SKILL.md',
            message: 'err',
            code: SkillErrorCode.PARSE_ERROR,
          },
        ],
      ),
      makeManifest(
        [],
        [
          {
            relativeFilePath: 'broken/SKILL.md',
            message: 'err',
            code: 'UNKNOWN_CODE' as SkillErrorCode,
          },
        ],
      ),
      withHook({
        PreToolUse: [
          {
            hooks: [{ type: HookType.Command, command: 'echo', once: false }],
          },
        ],
      }),
      withHook({
        PreToolUse: [
          {
            hooks: [
              { type: HookType.Command, command: 'echo', enabled: 'yes' },
            ],
          },
        ],
      }),
      withHook({
        PreToolUse: [
          {
            hooks: [{ type: HookType.Command, command: 'echo', timeout: '5' }],
          },
        ],
      }),
      withHook({
        PreToolUse: [
          {
            hooks: [{ type: HookType.Command, command: 'echo', shell: 'zsh' }],
          },
        ],
      }),
      withHook({
        PreToolUse: [
          {
            hooks: [
              {
                type: HookType.Http,
                url: 'https://example.test/hook',
                headers: { 'x-test': 1 },
              },
            ],
          },
        ],
      }),
      withHook({
        PreToolUse: [
          {
            hooks: [
              {
                type: HookType.Http,
                url: 'https://example.test/hook',
                allowedEnvVars: ['OK', 1],
              },
            ],
          },
        ],
      }),
      withHook({ PreToolUse: [{ hooks: [] }] }),
      withHook({ PreToolUse: [] }),
      withEntry({ paths: [] }),
      withEntry({ allowedTools: ['read_file', 1] as unknown as string[] }),
      withEntry({ mcpServers: ['jira', 1] as unknown as string[] }),
      withEntry({ mcpServers: 'jira' as unknown as string[] }),
      withEntry({ description: '   ' }),
      withEntry({ disableModelInvocation: false }),
      withEntry({ userInvocable: 'yes' as unknown as boolean }),
    ];

    expect(parseBundledSkillsManifest('{not json')).toBeNull();
    for (const payload of invalidPayloads) {
      expect(parseBundledSkillsManifest(JSON.stringify(payload))).toBeNull();
    }
  });

  it('defers body reads on materialization, deduplicates concurrent async loads, and isolates clones', async () => {
    const filePath = writeSkill(
      tempRoot,
      'demo',
      '---\nname: demo\ndescription: Demo skill\n---\n\nDetailed body.\n',
    );
    const skill = materializeBundledSkillFromManifest(
      {
        dirName: 'demo',
        relativeFilePath: 'demo/SKILL.md',
        name: 'demo',
        description: 'Demo skill',
        allowedTools: ['read_file'],
        mcpServers: ['jira'],
      },
      tempRoot,
    );

    expect(skill.filePath).toBe(filePath);
    expect(skill.skillRoot).toBe(path.dirname(filePath));
    expect(hasUnloadedSkillBody(skill)).toBe(true);
    expect(readFileSpy).not.toHaveBeenCalled();

    // Cloning must not trigger body reads, and mutations must stay isolated.
    const clone = cloneSkillConfig(skill);
    expect(hasUnloadedSkillBody(skill)).toBe(true);
    expect(hasUnloadedSkillBody(clone)).toBe(true);
    expect(readFileSpy).not.toHaveBeenCalled();
    clone.allowedTools?.push('write_file');
    expect(skill.allowedTools).toEqual(['read_file']);
    clone.mcpServers?.push('confluence');
    expect(skill.mcpServers).toEqual(['jira']);

    // Concurrent async loads share one readFile call.
    readFileSpy.mockClear();
    const [first, second] = await Promise.all([
      ensureSkillBodyLoaded(skill),
      ensureSkillBodyLoaded(skill),
    ]);
    expect(first).toBe(skill);
    expect(second).toBe(skill);
    expect(hasUnloadedSkillBody(skill)).toBe(false);
    expect(skill.body).toBe('Detailed body.');
    expect(skill.mcpServers).toEqual(['jira']);
    expect(readFileSpy).toHaveBeenCalledTimes(1);

    // Subsequent ensureSkillBodyLoaded is a no-op.
    await ensureSkillBodyLoaded(skill);
    expect(readFileSpy).toHaveBeenCalledTimes(1);

    // Lazy sync fallback on the untouched clone reads on first access and caches.
    expect(clone.body).toBe('Detailed body.');
    expect(hasUnloadedSkillBody(clone)).toBe(false);
    clone.body = 'overridden';
    expect(skill.body).toBe('Detailed body.');
  });

  it('throws typed SkillError when async body loading hits a missing or corrupt SKILL.md', async () => {
    const missing = materializeBundledSkillFromManifest(
      {
        dirName: 'missing',
        relativeFilePath: 'missing/SKILL.md',
        name: 'missing',
        description: 'Missing file',
      },
      tempRoot,
    );
    await expect(ensureSkillBodyLoaded(missing)).rejects.toMatchObject({
      code: SkillErrorCode.FILE_ERROR,
    });

    writeSkill(tempRoot, 'corrupt', 'no frontmatter at all');
    const corrupt = materializeBundledSkillFromManifest(
      {
        dirName: 'corrupt',
        relativeFilePath: 'corrupt/SKILL.md',
        name: 'corrupt',
        description: 'Corrupt file',
      },
      tempRoot,
    );
    await expect(ensureSkillBodyLoaded(corrupt)).rejects.toMatchObject({
      code: SkillErrorCode.PARSE_ERROR,
    });

    writeSkill(
      tempRoot,
      'missing',
      '---\nname: missing\ndescription: Restored\n---\n\nRecovered body.\n',
    );
    await expect(ensureSkillBodyLoaded(missing)).resolves.toBe(missing);
    expect(hasUnloadedSkillBody(missing)).toBe(false);
    expect(missing.body).toBe('Recovered body.');
  });

  it('reports async body load failures through the bound error handler once per attempt', async () => {
    const filePath = writeSkill(
      tempRoot,
      'async-handler',
      '---\nname: async-handler\ndescription: Handler\n---\n\nBody.\n',
    );
    const onError = vi.fn();
    const onSuccess = vi.fn();
    const skill = materializeBundledSkillFromManifest(
      {
        dirName: 'async-handler',
        relativeFilePath: 'async-handler/SKILL.md',
        name: 'async-handler',
        description: 'Handler',
      },
      tempRoot,
      onError,
      onSuccess,
    );
    fsSync.rmSync(filePath);

    const results = await Promise.all([
      ensureSkillBodyLoaded(skill).catch((error: unknown) => error),
      ensureSkillBodyLoaded(skill).catch((error: unknown) => error),
    ]);
    expect(results.every((error) => error instanceof SkillError)).toBe(true);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toBe(filePath);
    expect((onError.mock.calls[0]?.[1] as SkillError).code).toBe(
      SkillErrorCode.FILE_ERROR,
    );
    expect(onSuccess).not.toHaveBeenCalled();

    writeSkill(
      tempRoot,
      'async-handler',
      '---\nname: async-handler\ndescription: Handler\n---\n\nRecovered.\n',
    );
    await ensureSkillBodyLoaded(skill);
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(skill.body).toBe('Recovered.');
  });

  it('throws typed SkillError on synchronous body access for missing or corrupt installed files', () => {
    const missing = materializeBundledSkillFromManifest(
      {
        dirName: 'missing',
        relativeFilePath: 'missing/SKILL.md',
        name: 'missing',
        description: 'Missing file',
      },
      tempRoot,
    );
    let missingError: unknown;
    try {
      void missing.body;
    } catch (error) {
      missingError = error;
    }
    expect(missingError).toBeInstanceOf(SkillError);
    expect((missingError as SkillError).code).toBe(SkillErrorCode.FILE_ERROR);
    expect(hasUnloadedSkillBody(missing)).toBe(true);

    writeSkill(tempRoot, 'corrupt-sync', 'no frontmatter at all');
    const corrupt = materializeBundledSkillFromManifest(
      {
        dirName: 'corrupt-sync',
        relativeFilePath: 'corrupt-sync/SKILL.md',
        name: 'corrupt-sync',
        description: 'Corrupt file',
      },
      tempRoot,
    );
    let corruptError: unknown;
    try {
      void corrupt.body;
    } catch (error) {
      corruptError = error;
    }
    expect(corruptError).toBeInstanceOf(SkillError);
    expect((corruptError as SkillError).code).toBe(SkillErrorCode.PARSE_ERROR);
    expect(hasUnloadedSkillBody(corrupt)).toBe(true);
  });

  it('drops creator load handlers on cloned lazy skills and rebinds on demand', () => {
    const filePath = writeSkill(
      tempRoot,
      'clone-handler',
      '---\nname: clone-handler\ndescription: Clone handler\n---\n\nClone body.\n',
    );
    const onError = vi.fn();
    const onSuccess = vi.fn();
    const skill = materializeBundledSkillFromManifest(
      {
        dirName: 'clone-handler',
        relativeFilePath: 'clone-handler/SKILL.md',
        name: 'clone-handler',
        description: 'Clone handler',
      },
      tempRoot,
      onError,
      onSuccess,
    );
    const clone = cloneSkillConfig(skill);

    fsSync.rmSync(filePath);
    let thrown: unknown;
    try {
      void clone.body;
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(SkillError);
    expect(onError).not.toHaveBeenCalled();
    expect(onSuccess).not.toHaveBeenCalled();
    expect(hasUnloadedSkillBody(clone)).toBe(true);

    const reboundError = vi.fn();
    bindSkillBodyErrorHandler(clone, reboundError);
    thrown = undefined;
    try {
      void clone.body;
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(SkillError);
    expect(reboundError).toHaveBeenCalledTimes(1);
    expect(reboundError.mock.calls[0]?.[0]).toBe(filePath);
  });

  it('does not overwrite a body replaced or read synchronously while an async load is in flight', async () => {
    writeSkill(
      tempRoot,
      'race',
      '---\nname: race\ndescription: Race\n---\n\nDisk body.\n',
    );
    const makeRaceSkill = () =>
      materializeBundledSkillFromManifest(
        {
          dirName: 'race',
          relativeFilePath: 'race/SKILL.md',
          name: 'race',
          description: 'Race',
        },
        tempRoot,
      );

    const overrideSkill = makeRaceSkill();
    let releaseOverride!: () => void;
    const overrideGate = new Promise<void>((resolve) => {
      releaseOverride = resolve;
    });
    spies.readFile.mockImplementation(async (...args: unknown[]) => {
      await overrideGate;
      return (spies.realReadFile as (...a: unknown[]) => Promise<string>)(
        ...args,
      );
    });
    const pendingOverride = ensureSkillBodyLoaded(overrideSkill);
    await vi.waitFor(() => expect(spies.readFile).toHaveBeenCalledTimes(1));
    overrideSkill.body = 'override';
    expect(hasUnloadedSkillBody(overrideSkill)).toBe(false);
    releaseOverride();
    await pendingOverride;
    expect(overrideSkill.body).toBe('override');
    expect(hasUnloadedSkillBody(overrideSkill)).toBe(false);
    spies.readFile.mockClear();
    await ensureSkillBodyLoaded(overrideSkill);
    expect(spies.readFile).not.toHaveBeenCalled();

    resetSpies();
    const syncSkill = makeRaceSkill();
    let releaseSync!: () => void;
    const syncGate = new Promise<void>((resolve) => {
      releaseSync = resolve;
    });
    spies.readFile.mockImplementation(async () => {
      await syncGate;
      return '---\nname: race\ndescription: Race\n---\n\nStale async body.\n';
    });
    const pendingSync = ensureSkillBodyLoaded(syncSkill);
    await vi.waitFor(() => expect(spies.readFile).toHaveBeenCalledTimes(1));
    expect(syncSkill.body).toBe('Disk body.');
    expect(hasUnloadedSkillBody(syncSkill)).toBe(false);
    releaseSync();
    await pendingSync;
    expect(syncSkill.body).toBe('Disk body.');
    expect(hasUnloadedSkillBody(syncSkill)).toBe(false);
  });
});

describe('SkillManager bundled manifest integration', () => {
  let tempRoot: string;
  let bundledDir: string;
  let projectRoot: string;

  beforeEach(() => {
    tempRoot = fsSync.mkdtempSync(
      path.join(os.tmpdir(), 'skill-mgr-manifest-'),
    );
    bundledDir = path.join(tempRoot, 'bundled');
    projectRoot = path.join(tempRoot, 'project');
    fsSync.mkdirSync(bundledDir, { recursive: true });
    fsSync.mkdirSync(projectRoot, { recursive: true });
    resetSpies();
  });

  afterEach(() => {
    fsSync.rmSync(tempRoot, { recursive: true, force: true });
  });

  function createManager(overrides: Parameters<typeof makeFakeConfig>[0] = {}) {
    const config = makeFakeConfig({
      cwd: projectRoot,
      targetDir: projectRoot,
      disabledSkillLevels: ['user', 'extension'],
      ...overrides,
    });
    const manager = new SkillManager(config);
    setBundledDir(manager, bundledDir);
    return { config, manager };
  }

  it('hits the manifest on cold discovery without reading SKILL.md bodies or parsing YAML, then matches full parsing field-for-field on demand', async () => {
    // Copy the real 16 shipped bundled skills into a relocated temp directory.
    const shippedDirs = fsSync
      .readdirSync(REAL_BUNDLED_DIR, { withFileTypes: true })
      .filter(
        (d) =>
          d.isDirectory() &&
          fsSync.existsSync(path.join(REAL_BUNDLED_DIR, d.name, 'SKILL.md')),
      )
      .map((d) => d.name)
      .sort();

    const manifestDir = path.join(tempRoot, 'relocated-with-manifest');
    const scanDir = path.join(tempRoot, 'relocated-without-manifest');
    for (const dirName of shippedDirs) {
      const srcFile = path.join(REAL_BUNDLED_DIR, dirName, 'SKILL.md');
      const content = fsSync.readFileSync(srcFile, 'utf8');
      writeSkill(manifestDir, dirName, content);
      writeSkill(scanDir, dirName, content);
    }
    // 1. Baseline full scan without manifest.
    const { manager: scanManager } = createManager({
      disabledSkillLevels: ['project', 'user', 'extension'],
    });
    writeManifestForDir(manifestDir, scanManager);
    setBundledDir(scanManager, scanDir);
    const scannedSkills = await scanManager.listSkills({
      level: 'bundled',
      force: true,
    });
    const scannedByName = new Map(scannedSkills.map((s) => [s.name, s]));

    // 2. Cold discovery with manifest.
    readFileSpy.mockClear();
    readdirSpy.mockClear();
    parseYamlSpy.mockClear();

    const { manager: manifestManager } = createManager({
      disabledSkillLevels: ['project', 'user', 'extension'],
    });
    setBundledDir(manifestManager, manifestDir);
    const discovered = await manifestManager.listSkills({
      level: 'bundled',
      force: true,
    });

    expect(discovered).toHaveLength(shippedDirs.length);
    expect(readdirSpy).not.toHaveBeenCalled();
    expect(parseYamlSpy).not.toHaveBeenCalled();
    expect(readFileSpy).toHaveBeenCalledTimes(1);
    expect(String(readFileSpy.mock.calls[0][0])).toBe(
      path.join(manifestDir, BUNDLED_SKILLS_MANIFEST_FILENAME),
    );
    expect(discovered.every((skill) => hasUnloadedSkillBody(skill))).toBe(true);
    expect(manifestManager.hasDiscoveryErrors()).toBe(false);

    // 3. On-demand load of every skill reads only that skill's SKILL.md,
    //    never runs YAML parsing, binds relocated paths, and matches full parse.
    for (const dirName of shippedDirs) {
      readFileSpy.mockClear();
      parseYamlSpy.mockClear();
      const loaded = await manifestManager.loadSkillForRuntime(
        dirName,
        'bundled',
      );
      expect(loaded).not.toBeNull();
      expect(readFileSpy).toHaveBeenCalledTimes(1);
      expect(String(readFileSpy.mock.calls[0][0])).toBe(
        path.join(manifestDir, dirName, 'SKILL.md'),
      );
      expect(parseYamlSpy).not.toHaveBeenCalled();
      expect(hasUnloadedSkillBody(loaded!)).toBe(false);

      const expected = scannedByName.get(dirName)!;
      expect(loaded).toEqual({
        ...expected,
        filePath: path.join(manifestDir, dirName, 'SKILL.md'),
        skillRoot: path.join(manifestDir, dirName),
      });
    }
  });

  it.each([
    ['missing manifest', null],
    ['corrupt JSON', '{broken'],
    [
      'unsupported version',
      JSON.stringify({ version: 2, skills: [], parseErrors: [] }),
    ],
    [
      'invalid entry schema',
      JSON.stringify(
        makeManifest([
          {
            dirName: '../bad',
            relativeFilePath: '../bad/SKILL.md',
            name: 'bad',
            description: 'bad',
          },
        ]),
      ),
    ],
  ])(
    'falls back seamlessly to directory scanning on %s',
    async (_label, manifestPayload) => {
      writeSkill(
        bundledDir,
        'fallback-skill',
        '---\nname: fallback-skill\ndescription: Fallback works\n---\n\nFallback body.\n',
      );
      if (manifestPayload !== null) {
        fsSync.writeFileSync(
          path.join(bundledDir, BUNDLED_SKILLS_MANIFEST_FILENAME),
          manifestPayload,
          'utf8',
        );
      }

      const { manager } = createManager({
        disabledSkillLevels: ['project', 'user', 'extension'],
      });
      const skills = await manager.listSkills({
        level: 'bundled',
        force: true,
      });

      expect(skills).toHaveLength(1);
      expect(skills[0].name).toBe('fallback-skill');
      expect(skills[0].body).toBe('Fallback body.');
      expect(hasUnloadedSkillBody(skills[0])).toBe(false);
      expect(manager.hasDiscoveryErrors()).toBe(false);
      expect(manager.getParseErrors().size).toBe(0);
    },
  );

  it('replays manifest parseErrors with runtime-bound paths and handles missing SKILL.md on demand', async () => {
    writeSkill(
      bundledDir,
      'good',
      '---\nname: good\ndescription: Good skill\n---\n\nGood body.\n',
    );
    writeSkill(bundledDir, 'broken', 'not valid frontmatter');

    const { manager } = createManager({
      disabledSkillLevels: ['project', 'user', 'extension'],
    });
    writeManifestForDir(bundledDir, manager);
    const skills = await manager.listSkills({ level: 'bundled', force: true });

    expect(skills.map((s) => s.name)).toEqual(['good']);
    expect(manager.hasDiscoveryErrors()).toBe(true);
    expect(manager.hasDiscoveryReadErrors()).toBe(false);
    const brokenPath = path.join(bundledDir, 'broken', 'SKILL.md');
    expect(manager.getParseErrors().get(brokenPath)).toBeInstanceOf(SkillError);
    expect(manager.getParseErrors().get(brokenPath)?.code).toBe(
      SkillErrorCode.PARSE_ERROR,
    );

    // Deleting a valid skill's SKILL.md after discovery surfaces loadSkill's failure.
    const goodPath = path.join(bundledDir, 'good', 'SKILL.md');
    fsSync.rmSync(goodPath);
    await expect(manager.loadSkill('good', 'bundled')).rejects.toMatchObject({
      code: SkillErrorCode.FILE_ERROR,
    });
    expect(manager.getParseErrors().get(goodPath)?.code).toBe(
      SkillErrorCode.FILE_ERROR,
    );
  });

  it('surfaces damaged installed bundled files after manifest discovery on sync body access', async () => {
    writeSkill(
      bundledDir,
      'deleted-after-build',
      '---\nname: deleted-after-build\ndescription: Deleted\n---\n\nBody.\n',
    );
    writeSkill(
      bundledDir,
      'corrupted-after-build',
      '---\nname: corrupted-after-build\ndescription: Corrupted\n---\n\nBody.\n',
    );

    const { manager } = createManager({
      disabledSkillLevels: ['project', 'user', 'extension'],
    });
    writeManifestForDir(bundledDir, manager);
    const skills = await manager.listSkills({ level: 'bundled', force: true });
    const deleted = skills.find((s) => s.name === 'deleted-after-build')!;
    const corrupted = skills.find((s) => s.name === 'corrupted-after-build')!;
    expect(hasUnloadedSkillBody(deleted)).toBe(true);
    expect(hasUnloadedSkillBody(corrupted)).toBe(true);
    expect(manager.getParseErrors().size).toBe(0);

    fsSync.rmSync(deleted.filePath);
    fsSync.writeFileSync(corrupted.filePath, 'no frontmatter', 'utf8');

    expect(() => deleted.body).toThrow(SkillError);
    expect(manager.getParseErrors().get(deleted.filePath)?.code).toBe(
      SkillErrorCode.FILE_ERROR,
    );
    expect(() => corrupted.body).toThrow(SkillError);
    expect(manager.getParseErrors().get(corrupted.filePath)?.code).toBe(
      SkillErrorCode.PARSE_ERROR,
    );
  });

  it('preserves safe mode, precedence (project > user > extension > bundled), and generated-ui discovery', async () => {
    writeSkill(
      bundledDir,
      'shared',
      '---\nname: shared\ndescription: Bundled shared\n---\n\nBundled body.\n',
    );
    writeSkill(
      bundledDir,
      'bundled-only',
      '---\nname: bundled-only\ndescription: Only bundled\n---\n\nBundled only body.\n',
    );

    // Project skill shadows bundled `shared`.
    writeSkill(
      path.join(projectRoot, '.qwen', 'skills'),
      'shared',
      '---\nname: shared\ndescription: Project shared\n---\n\nProject body.\n',
    );

    // Controlled generated-ui directory (no manifest) merges with bundled dir.
    const generatedUiDir = path.join(tempRoot, 'generated-ui', 'skills');
    writeSkill(
      generatedUiDir,
      'generated-ui',
      '---\nname: generated-ui\ndescription: Generated UI skill\n---\n\nGenerated UI body.\n',
    );

    const { manager } = createManager({
      disabledSkillLevels: ['user'],
    });
    writeManifestForDir(bundledDir, manager);
    const config = (
      manager as unknown as { config: ReturnType<typeof makeFakeConfig> }
    ).config;
    vi.spyOn(config, 'getBundledGeneratedUiSkillsDir').mockReturnValue(
      generatedUiDir,
    );
    vi.spyOn(config, 'getBundledGeneratedUiStatus').mockReturnValue({
      version: 1,
      enabled: true,
    });
    vi.spyOn(config, 'getActiveExtensions').mockReturnValue([
      {
        id: 'ext-1',
        name: 'ext',
        version: '1.0.0',
        isActive: true,
        path: path.join(tempRoot, 'ext'),
        config: { name: 'ext', version: '1.0.0' },
        contextFiles: [],
        skills: [
          {
            name: 'ext-skill',
            description: 'Extension skill',
            body: 'Ext body',
            filePath: path.join(tempRoot, 'ext', 'SKILL.md'),
            level: 'extension',
          },
        ],
      },
    ]);

    readFileSpy.mockClear();
    const all = await manager.listSkills({ force: true });
    expect(all.map((s) => [s.name, s.level])).toEqual([
      ['bundled-only', 'bundled'],
      ['ext:ext-skill', 'extension'],
      ['generated-ui', 'bundled'],
      ['shared', 'project'],
    ]);
    // Bundled `bundled-only` remained lazy despite merging with other levels.
    const bundledOnly = all.find((s) => s.name === 'bundled-only')!;
    expect(hasUnloadedSkillBody(bundledOnly)).toBe(true);
    expect(
      readFileSpy.mock.calls.some(([p]) =>
        String(p).endsWith(path.join('bundled-only', 'SKILL.md')),
      ),
    ).toBe(false);

    // Safe mode loads only bundled skills (still hitting manifest) and skips project/extension.
    const { manager: safeManager } = createManager({
      disabledSkillLevels: [],
    });
    const safeConfig = (
      safeManager as unknown as { config: ReturnType<typeof makeFakeConfig> }
    ).config;
    vi.spyOn(safeConfig, 'isSafeMode').mockReturnValue(true);

    readFileSpy.mockClear();
    readdirSpy.mockClear();
    const safeSkills = await safeManager.listSkills({ force: true });
    expect(safeSkills.map((s) => [s.name, s.level])).toEqual([
      ['bundled-only', 'bundled'],
      ['shared', 'bundled'],
    ]);
    expect(readdirSpy).not.toHaveBeenCalled();
    expect(readFileSpy).toHaveBeenCalledTimes(1);
    expect(safeSkills.every((s) => hasUnloadedSkillBody(s))).toBe(true);
  });

  it('keeps bundled bodies unloaded across session-scoped workspace discovery cache hits', async () => {
    writeSkill(
      bundledDir,
      'cached-bundled',
      '---\nname: cached-bundled\ndescription: Cached\n---\n\nCached body.\n',
    );
    const first = createManager({
      disabledSkillLevels: ['project', 'user', 'extension'],
    });
    writeManifestForDir(bundledDir, first.manager);
    const second = createManager({
      disabledSkillLevels: ['project', 'user', 'extension'],
    });

    readFileSpy.mockClear();
    const firstList = await sessionIdContext.run('sess-1', () =>
      first.manager.listSkills({ level: 'bundled' }),
    );
    expect(firstList).toHaveLength(1);
    expect(hasUnloadedSkillBody(firstList[0])).toBe(true);
    expect(readFileSpy).toHaveBeenCalledTimes(1);

    // Mutating first session's skill body does not leak into the shared cache.
    firstList[0].body = 'mutated-in-sess-1';

    readFileSpy.mockClear();
    const secondList = await sessionIdContext.run('sess-2', () =>
      second.manager.listSkills({ level: 'bundled' }),
    );
    expect(secondList).toHaveLength(1);
    expect(hasUnloadedSkillBody(secondList[0])).toBe(true);
    // Warm workspace discovery cache hit reads neither manifest nor SKILL.md.
    expect(readFileSpy).not.toHaveBeenCalled();
    expect(secondList[0].body).toBe('Cached body.');
  });

  it('invalidates the session-scoped workspace discovery cache when the manifest is rewritten in place', async () => {
    writeSkill(
      bundledDir,
      'observed-bundled',
      '---\nname: observed-bundled\ndescription: Observed\n---\n\nObserved body.\n',
    );
    const first = createManager({
      disabledSkillLevels: ['project', 'user', 'extension'],
    });
    writeManifestForDir(bundledDir, first.manager);
    const second = createManager({
      disabledSkillLevels: ['project', 'user', 'extension'],
    });

    const firstList = await sessionIdContext.run('sess-rewrite-1', () =>
      first.manager.listSkills({ level: 'bundled' }),
    );
    expect(firstList.map((s) => s.name)).toEqual(['observed-bundled']);

    const manifestPath = path.join(
      bundledDir,
      BUNDLED_SKILLS_MANIFEST_FILENAME,
    );
    fsSync.writeFileSync(
      manifestPath,
      `${JSON.stringify(makeManifest([]))}\n`,
      'utf8',
    );

    readFileSpy.mockClear();
    const secondList = await sessionIdContext.run('sess-rewrite-2', () =>
      second.manager.listSkills({ level: 'bundled' }),
    );
    expect(secondList).toEqual([]);
    expect(readFileSpy).toHaveBeenCalledTimes(1);
    expect(String(readFileSpy.mock.calls[0][0])).toBe(manifestPath);
  });

  it('attributes sync body failures on cache clones to the accessing manager', async () => {
    writeSkill(
      bundledDir,
      'clone-damage',
      '---\nname: clone-damage\ndescription: Clone damage\n---\n\nClone damage body.\n',
    );
    const first = createManager({
      disabledSkillLevels: ['project', 'user', 'extension'],
    });
    writeManifestForDir(bundledDir, first.manager);
    const second = createManager({
      disabledSkillLevels: ['project', 'user', 'extension'],
    });

    const firstList = await sessionIdContext.run('sess-origin', () =>
      first.manager.listSkills({ level: 'bundled' }),
    );
    expect(firstList).toHaveLength(1);
    expect(hasUnloadedSkillBody(firstList[0])).toBe(true);

    const filePath = path.join(bundledDir, 'clone-damage', 'SKILL.md');

    readFileSpy.mockClear();
    const secondList = await sessionIdContext.run('sess-accessor', () =>
      second.manager.listSkills({ level: 'bundled' }),
    );
    expect(secondList).toHaveLength(1);
    expect(readFileSpy).not.toHaveBeenCalled();
    expect(hasUnloadedSkillBody(secondList[0])).toBe(true);

    fsSync.rmSync(filePath);
    let thrown: unknown;
    try {
      void secondList[0].body;
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(SkillError);
    expect((thrown as SkillError).code).toBe(SkillErrorCode.FILE_ERROR);
    expect(second.manager.getParseErrors().get(filePath)?.code).toBe(
      SkillErrorCode.FILE_ERROR,
    );
    expect(first.manager.getParseErrors().size).toBe(0);
  });

  it('invalidates the session-scoped cache when a corrupt manifest is repaired in place', async () => {
    writeSkill(
      bundledDir,
      'repair-bundled',
      '---\nname: repair-bundled\ndescription: Repair\n---\n\nRepair body.\n',
    );
    const manifestPath = path.join(
      bundledDir,
      BUNDLED_SKILLS_MANIFEST_FILENAME,
    );
    fsSync.writeFileSync(manifestPath, '{corrupt', 'utf8');

    const first = createManager({
      disabledSkillLevels: ['project', 'user', 'extension'],
    });
    const second = createManager({
      disabledSkillLevels: ['project', 'user', 'extension'],
    });

    const firstList = await sessionIdContext.run('sess-corrupt', () =>
      first.manager.listSkills({ level: 'bundled' }),
    );
    expect(firstList.map((skill) => skill.name)).toEqual(['repair-bundled']);

    fsSync.writeFileSync(
      manifestPath,
      `${JSON.stringify(makeManifest([]))}\n`,
      'utf8',
    );
    readFileSpy.mockClear();
    const secondList = await sessionIdContext.run('sess-repaired', () =>
      second.manager.listSkills({ level: 'bundled' }),
    );
    expect(secondList).toEqual([]);
    expect(readFileSpy).toHaveBeenCalledTimes(1);
    expect(String(readFileSpy.mock.calls[0][0])).toBe(manifestPath);
  });

  it('drops manifest entries whose SKILL.md is missing like directory discovery', async () => {
    writeSkill(
      bundledDir,
      'present-skill',
      '---\nname: present-skill\ndescription: Present\n---\n\nPresent body.\n',
    );
    fsSync.writeFileSync(
      path.join(bundledDir, BUNDLED_SKILLS_MANIFEST_FILENAME),
      `${JSON.stringify(
        makeManifest([
          {
            dirName: 'present-skill',
            relativeFilePath: 'present-skill/SKILL.md',
            name: 'present-skill',
            description: 'Present',
          },
          {
            dirName: 'missing-skill',
            relativeFilePath: 'missing-skill/SKILL.md',
            name: 'missing-skill',
            description: 'Missing',
          },
        ]),
      )}\n`,
      'utf8',
    );
    const { manager } = createManager({
      disabledSkillLevels: ['project', 'user', 'extension'],
    });
    const skills = await manager.listSkills({ level: 'bundled', force: true });
    expect(skills.map((s) => s.name)).toEqual(['present-skill']);
    expect(manager.hasDiscoveryErrors()).toBe(false);
    expect(manager.hasDiscoveryReadErrors()).toBe(false);
    expect(manager.getParseErrors().size).toBe(0);
  });

  it('drops unreadable manifest entries as FILE_ERROR like directory discovery', async () => {
    writeSkill(
      bundledDir,
      'readable-skill',
      '---\nname: readable-skill\ndescription: Readable\n---\n\nReadable body.\n',
    );
    writeSkill(
      bundledDir,
      'unreadable-skill',
      '---\nname: unreadable-skill\ndescription: Unreadable\n---\n\nUnreadable body.\n',
    );
    const { manager } = createManager({
      disabledSkillLevels: ['project', 'user', 'extension'],
    });
    writeManifestForDir(bundledDir, manager);
    const unreadablePath = path.join(
      bundledDir,
      'unreadable-skill',
      'SKILL.md',
    );
    spies.access.mockImplementation(
      async (filePath: unknown, ...args: unknown[]) => {
        const mode = typeof args[0] === 'number' ? args[0] : 0;
        if (
          String(filePath) === unreadablePath &&
          (mode & fsSync.constants.R_OK) !== 0
        ) {
          throw Object.assign(new Error('EACCES: permission denied'), {
            code: 'EACCES',
          });
        }
        return (spies.realAccess as (...a: unknown[]) => Promise<void>)(
          filePath,
          ...args,
        );
      },
    );

    const skills = await manager.listSkills({ level: 'bundled', force: true });
    expect(spies.access).toHaveBeenCalledWith(
      unreadablePath,
      fsSync.constants.R_OK,
    );
    expect(skills.map((s) => s.name)).toEqual(['readable-skill']);
    expect(manager.hasDiscoveryErrors()).toBe(true);
    expect(manager.hasDiscoveryReadErrors()).toBe(true);
    expect(manager.getParseErrors().get(unreadablePath)?.code).toBe(
      SkillErrorCode.FILE_ERROR,
    );
  });

  it('publishes readable manifest entries without reading content and surfaces corrupt content lazily', async () => {
    writeSkill(
      bundledDir,
      'corrupt-present',
      '---\nname: corrupt-present\ndescription: Corrupt\n---\n\nCorrupt body.\n',
    );
    const { manager } = createManager({
      disabledSkillLevels: ['project', 'user', 'extension'],
    });
    writeManifestForDir(bundledDir, manager);
    const filePath = path.join(bundledDir, 'corrupt-present', 'SKILL.md');
    fsSync.writeFileSync(
      filePath,
      'corrupt content without frontmatter',
      'utf8',
    );

    readFileSpy.mockClear();
    const skills = await manager.listSkills({ level: 'bundled', force: true });
    expect(skills.map((s) => s.name)).toEqual(['corrupt-present']);
    expect(manager.hasDiscoveryErrors()).toBe(false);
    expect(manager.hasDiscoveryReadErrors()).toBe(false);
    expect(manager.getParseErrors().size).toBe(0);
    expect(readFileSpy).toHaveBeenCalledTimes(1);

    await expect(
      manager.loadSkill('corrupt-present', 'bundled'),
    ).rejects.toMatchObject({ code: SkillErrorCode.PARSE_ERROR });
    expect(manager.getParseErrors().get(filePath)?.code).toBe(
      SkillErrorCode.PARSE_ERROR,
    );
  });

  it('surfaces manifest warnings when loading bundled skills', async () => {
    writeSkill(
      bundledDir,
      'empty-manifest-body',
      '---\nname: empty-manifest-body\ndescription: Empty body\n---\n   \n',
    );
    const { manager } = createManager({
      disabledSkillLevels: ['project', 'user', 'extension'],
    });
    const manifest = writeManifestForDir(bundledDir, manager);
    expect(manifest.skills[0]?.warnings).toEqual(['Skill body is empty']);

    spies.debugWarn.mockClear();
    const skills = await manager.listSkills({ level: 'bundled', force: true });
    expect(skills.map((s) => s.name)).toEqual(['empty-manifest-body']);
    expect(spies.debugWarn).toHaveBeenCalledWith(
      'SKILL_MANAGER',
      expect.stringContaining(
        'Bundled skill "empty-manifest-body" warnings: Skill body is empty',
      ),
    );
  });

  it('does not publish a manifest snapshot rewritten between readFile and observe', async () => {
    writeSkill(
      bundledDir,
      'old-skill',
      '---\nname: old-skill\ndescription: Old\n---\n\nOld body.\n',
    );
    writeSkill(
      bundledDir,
      'new-skill',
      '---\nname: new-skill\ndescription: New\n---\n\nNew body.\n',
    );
    const manifestPath = path.join(
      bundledDir,
      BUNDLED_SKILLS_MANIFEST_FILENAME,
    );
    const oldRaw = `${JSON.stringify(
      makeManifest([
        {
          dirName: 'old-skill',
          relativeFilePath: 'old-skill/SKILL.md',
          name: 'old-skill',
          description: 'Old',
        },
      ]),
    )}\n`;
    const newRaw = `${JSON.stringify(
      makeManifest([
        {
          dirName: 'new-skill',
          relativeFilePath: 'new-skill/SKILL.md',
          name: 'new-skill',
          description: 'New',
        },
      ]),
    )}\n`;
    fsSync.writeFileSync(manifestPath, oldRaw, 'utf8');

    let intercepted = false;
    spies.readFile.mockImplementation(async (...args: unknown[]) => {
      const filePath = String(args[0]);
      if (filePath === manifestPath && !intercepted) {
        intercepted = true;
        const staleRaw = await (
          spies.realReadFile as (...a: unknown[]) => Promise<string>
        )(...args);
        fsSync.writeFileSync(manifestPath, newRaw, 'utf8');
        return staleRaw;
      }
      return (spies.realReadFile as (...a: unknown[]) => Promise<string>)(
        ...args,
      );
    });

    const first = createManager({
      disabledSkillLevels: ['project', 'user', 'extension'],
    });
    const second = createManager({
      disabledSkillLevels: ['project', 'user', 'extension'],
    });

    const firstList = await sessionIdContext.run('sess-gap-1', () =>
      first.manager.listSkills({ level: 'bundled' }),
    );
    expect(firstList.map((s) => s.name)).toEqual(['old-skill']);

    readFileSpy.mockClear();
    const secondList = await sessionIdContext.run('sess-gap-2', () =>
      second.manager.listSkills({ level: 'bundled' }),
    );
    expect(secondList.map((s) => s.name)).toEqual(['new-skill']);
  });

  it('clears a recorded parse error once a lazy body loads successfully', async () => {
    writeSkill(
      bundledDir,
      'recover-async',
      '---\nname: recover-async\ndescription: Recover async\n---\n\nRecover body.\n',
    );
    writeSkill(
      bundledDir,
      'recover-sync',
      '---\nname: recover-sync\ndescription: Recover sync\n---\n\nRecover sync body.\n',
    );
    const { manager } = createManager({
      disabledSkillLevels: ['project', 'user', 'extension'],
    });
    writeManifestForDir(bundledDir, manager);
    const skills = await manager.listSkills({ level: 'bundled', force: true });
    const asyncSkill = skills.find((s) => s.name === 'recover-async')!;
    const syncSkill = skills.find((s) => s.name === 'recover-sync')!;

    fsSync.rmSync(asyncSkill.filePath);
    await expect(
      manager.loadSkill('recover-async', 'bundled'),
    ).rejects.toMatchObject({ code: SkillErrorCode.FILE_ERROR });
    expect(manager.getParseErrors().get(asyncSkill.filePath)?.code).toBe(
      SkillErrorCode.FILE_ERROR,
    );
    writeSkill(
      bundledDir,
      'recover-async',
      '---\nname: recover-async\ndescription: Recover async\n---\n\nRecover body v2.\n',
    );
    const loaded = await manager.loadSkill('recover-async', 'bundled');
    expect(loaded?.body).toBe('Recover body v2.');
    expect(manager.getParseErrors().has(asyncSkill.filePath)).toBe(false);

    fsSync.rmSync(syncSkill.filePath);
    expect(() => syncSkill.body).toThrow(SkillError);
    expect(manager.getParseErrors().get(syncSkill.filePath)?.code).toBe(
      SkillErrorCode.FILE_ERROR,
    );
    writeSkill(
      bundledDir,
      'recover-sync',
      '---\nname: recover-sync\ndescription: Recover sync\n---\n\nRecover sync body v2.\n',
    );
    expect(syncSkill.body).toBe('Recover sync body v2.');
    expect(manager.getParseErrors().has(syncSkill.filePath)).toBe(false);
  });
});
