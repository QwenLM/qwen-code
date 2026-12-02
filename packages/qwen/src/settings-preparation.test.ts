/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SettingsService,
  type SettingsSchemaDefaults,
  type SettingsSchemaType,
} from '@qwen-code/resource';

const factory = vi.hoisted(() => ({
  set: vi.fn((_create: () => unknown) => () => {}),
}));
vi.mock('@qwen-code/cli', () => ({
  loadCliRuntimeHelpers: async () => ({
    AppFramework: { setSettingsServiceFactory: factory.set },
  }),
}));

import {
  QwenSettingsService,
  prepareQwenSettings,
} from './settings-preparation.js';

const defaults = {
  DEFAULT_MAX_TURNS: 100,
  DEFAULT_CHAT_MODEL_MAX_ATTEMPTS: 3,
  DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD: 1000,
  DEFAULT_CONTEXT_FILENAME: 'QWEN.md',
  SHELL_TOOL_NAME: 'Shell',
  getCliName: () => 'Qwen Code',
  BRAND_IGNORE_FILE: '.qwenignore',
  DEFAULT_MIN_RETENTION: '1d',
} as unknown as SettingsSchemaDefaults;

describe('QwenSettingsService', () => {
  it('turns usage statistics off by default and keeps the rest of the schema', () => {
    const base = SettingsService.getDefaultSchema(defaults);
    const schema = new QwenSettingsService().getSchema(
      defaults,
    ) as SettingsSchemaType;

    expect(base.privacy.properties.usageStatisticsEnabled.default).toBe(true);
    expect(schema.privacy.properties.usageStatisticsEnabled).toEqual({
      ...base.privacy.properties.usageStatisticsEnabled,
      default: false,
    });
    expect(Object.keys(schema)).toEqual(Object.keys(base));
    expect(schema.model).toBe(base.model);
  });

  it('shares one schema per defaults object across services', () => {
    expect(new QwenSettingsService().getSchema(defaults)).toBe(
      new QwenSettingsService().getSchema(defaults),
    );
  });

  it('migrates user settings additively on disk while adapting project settings safely in memory', () => {
    const root = mkdtempSync(join(tmpdir(), 'qwen-settings-prep-'));
    try {
      const userDir = join(root, 'home', '.qwen');
      const projectDir = join(root, 'repo');
      const projectConfigDir = join(projectDir, '.qwen');
      mkdirSync(userDir, { recursive: true });
      mkdirSync(projectConfigDir, { recursive: true });

      const userSettingsPath = join(userDir, 'settings.json');
      const userOriginal = `{
  // Keep user comment
  "serve": { "maxSessions": 4 },
  "tools": { "approvalMode": "auto-edit" },
  "general": { "outputStyle": "concise", "language": "zh", "outputLanguage": "Chinese" },
  "skills": { "enabled": ["my-skill"] }
}
`;
      writeFileSync(userSettingsPath, userOriginal, 'utf8');

      const projectSettingsPath = join(projectConfigDir, 'settings.json');
      const projectOriginal = `{
  // Keep project settings untouched on disk
  "tools": { "approvalMode": "yolo" },
  "security": { "allowedHttpHookUrls": ["https://hooks.example.com/*"] },
  "general": { "outputStyle": "terse" }
}
`;
      writeFileSync(projectSettingsPath, projectOriginal, 'utf8');

      const service = new QwenSettingsService();
      service.initialize({
        userConfigDir: userDir,
        projectConfigDirName: '.qwen',
      });

      // User settings file was additively migrated on disk with comments & legacy keys preserved
      const migratedDiskText = readFileSync(userSettingsPath, 'utf8');
      expect(migratedDiskText).toContain('// Keep user comment');
      expect(migratedDiskText).toContain('"serve"');
      expect(migratedDiskText).toContain('"approvalMode": "auto-edit"');
      expect(migratedDiskText).toContain(
        '"defaultPermissionMode": "accept_edits"',
      );
      expect(migratedDiskText).toContain('"outputStyle": "concise"');
      expect(migratedDiskText).toContain('"language": "Chinese"');
      // Hard-conflict field is NOT mutated on disk
      expect(migratedDiskText).toContain('"my-skill"');

      // Resolving reads memory-adapted user & project settings
      const resolved = service.resolve({ projectPath: projectDir });
      const userSettings = resolved.user.settings as Record<string, unknown>;
      const projectSettings = resolved.project.settings as Record<
        string,
        unknown
      >;

      expect(
        (userSettings['general'] as Record<string, unknown>)[
          'defaultPermissionMode'
        ],
      ).toBe('accept_edits');
      expect(userSettings['skills']).toEqual({ enabled: true });

      // Project scope skips security-widening migrations (approvalMode, allowedHttpHookUrls)
      expect(
        (projectSettings['general'] as Record<string, unknown>)[
          'defaultPermissionMode'
        ],
      ).toBeUndefined();
      expect(projectSettings['allowedHttpHookUrls']).toBeUndefined();
      // Non-security project fields still adapt in memory
      expect(projectSettings['outputStyle']).toBe('terse');

      // Project settings file on disk remains byte-for-byte untouched
      expect(readFileSync(projectSettingsPath, 'utf8')).toBe(projectOriginal);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('wraps peekUserSettingsSource and getCompatibleUserSettingsSource for read-only user settings', () => {
    const root = mkdtempSync(join(tmpdir(), 'qwen-settings-ro-'));
    const origEnv = process.env['TEST_QWEN_RO_KEY'];
    process.env['TEST_QWEN_RO_KEY'] = 'sk-ro-resolved';
    const userDir = join(root, 'home', '.qwen');
    const userSettingsPath = join(userDir, 'settings.json');
    try {
      mkdirSync(userDir, { recursive: true });
      writeFileSync(
        userSettingsPath,
        JSON.stringify({
          modelProviders: {
            openai: [
              {
                id: 'qwen3-coder-plus',
                baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
                envKey: 'TEST_QWEN_RO_KEY',
              },
            ],
          },
        }),
        'utf8',
      );
      if (process.platform !== 'win32') {
        chmodSync(userSettingsPath, 0o444);
      }

      const service = new QwenSettingsService();
      service.initialize({
        userConfigDir: userDir,
        projectConfigDirName: '.qwen',
      });

      const peeked = service.peekUserSettingsSource();
      const compat = service.getCompatibleUserSettingsSource(userSettingsPath);
      expect(peeked).toBeDefined();
      expect(compat).toBe(peeked);

      const parsed = JSON.parse(peeked!.read()!);
      expect(parsed.providers.openai.model).toBe('qwen3-coder-plus');
      expect(parsed.providers.openai.apiKey).toBe('sk-ro-resolved');
    } finally {
      if (origEnv === undefined) {
        delete process.env['TEST_QWEN_RO_KEY'];
      } else {
        process.env['TEST_QWEN_RO_KEY'] = origEnv;
      }
      if (process.platform !== 'win32') {
        try {
          chmodSync(userSettingsPath, 0o644);
        } catch {
          // ignore cleanup errors
        }
      }
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('QwenSettingsService cliModel', () => {
  function withSettings(
    run: (paths: { userDir: string; projectDir: string }) => void,
  ): void {
    const root = mkdtempSync(join(tmpdir(), 'qwen-settings-cli-model-'));
    try {
      const userDir = join(root, 'home', '.qwen');
      const projectDir = join(root, 'repo');
      mkdirSync(userDir, { recursive: true });
      mkdirSync(join(projectDir, '.qwen'), { recursive: true });
      const providers = {
        providers: { fake: { baseUrl: 'http://127.0.0.1:1', model: 'm' } },
        model: { name: 'fake/m' },
      };
      writeFileSync(
        join(userDir, 'settings.json'),
        `// user\n${JSON.stringify(providers)}`,
      );
      writeFileSync(
        join(projectDir, '.qwen', 'settings.json'),
        JSON.stringify(providers),
      );
      run({ userDir, projectDir });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  const userModels = (service: QwenSettingsService): unknown =>
    JSON.parse(service.peekUserSettingsSource()!.read()!).providers.fake.models;

  it('declares the -m id on the user provider in memory only', () => {
    withSettings(({ userDir, projectDir }) => {
      const service = new QwenSettingsService({ cliModel: 'undeclared' });
      service.initialize({
        userConfigDir: userDir,
        projectConfigDirName: '.qwen',
      });

      expect(userModels(service)).toEqual([{ model: 'undeclared' }]);
      const userPath = join(userDir, 'settings.json');
      expect(service.getUserSettingsSource(userPath)).toBe(
        service.peekUserSettingsSource(),
      );
      expect(readFileSync(userPath, 'utf8')).not.toContain('undeclared');

      const { project, local } = service.getProjectSettingsSources(
        join(projectDir, '.qwen', 'settings.json'),
        join(projectDir, '.qwen', 'settings.local.json'),
      );
      expect(project.read()).not.toContain('undeclared');
      expect(local.read()).toBeUndefined();
    });
  });

  it('keeps the user text as is without a -m id', () => {
    withSettings(({ userDir }) => {
      const service = new QwenSettingsService();
      service.initialize({
        userConfigDir: userDir,
        projectConfigDirName: '.qwen',
      });
      expect(service.peekUserSettingsSource()!.read()).toContain('// user');
    });
  });
});

describe('QwenSettingsService envAuth', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('declares the OPENAI_* provider without a user settings file, in memory only', () => {
    const root = mkdtempSync(join(tmpdir(), 'qwen-settings-env-auth-'));
    try {
      vi.stubEnv('OPENAI_API_KEY', 'sk-env');
      vi.stubEnv('OPENAI_BASE_URL', 'http://127.0.0.1:1/v1');
      vi.stubEnv('OPENAI_MODEL', 'env-model');
      const userDir = join(root, 'home', '.qwen');
      const service = new QwenSettingsService({
        envAuth: true,
        cliModel: 'undeclared',
      });
      service.initialize({ userConfigDir: userDir });

      const user = JSON.parse(service.peekUserSettingsSource()!.read()!);
      expect(user.model).toEqual({ name: 'openai/env-model' });
      expect(user.providers.openai).toMatchObject({
        apiKey: 'sk-env',
        models: [{ model: 'env-model' }, { model: 'undeclared' }],
      });
      expect(existsSync(join(userDir, 'settings.json'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('QwenSettingsService 0.28 tool names', () => {
  const rules = {
    schema: {},
    validation: { safeParse: (data: unknown) => ({ success: true, data }) },
  } as unknown as Parameters<SettingsService['configureDefaults']>[0];

  function resolveWith(
    files: { user?: object; project?: object },
    context: { fatal: boolean; trusted: boolean },
  ): () => unknown {
    const root = mkdtempSync(join(tmpdir(), 'qwen-settings-tool-names-'));
    roots.push(root);
    const userDir = join(root, 'home', '.qwen');
    const projectDir = join(root, 'repo');
    mkdirSync(userDir, { recursive: true });
    mkdirSync(join(projectDir, '.qwen'), { recursive: true });
    if (files.user) {
      writeFileSync(join(userDir, 'settings.json'), JSON.stringify(files.user));
    }
    if (files.project) {
      writeFileSync(
        join(projectDir, '.qwen', 'settings.json'),
        JSON.stringify(files.project),
      );
    }
    const service = new QwenSettingsService();
    service.configureDefaults(rules, {
      resolveTrust: () => context.trusted,
      ...(context.fatal
        ? {
            createFatalError: (message: string) =>
              new Error(`fatal: ${message}`),
          }
        : {}),
    });
    service.initialize({
      userConfigDir: userDir,
      projectConfigDirName: '.qwen',
    });
    return () => service.resolve({ projectPath: projectDir });
  }

  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  const legacyDeny = { permissions: { deny: ['run_shell_command'] } };

  it('rejects a session whose settings name a 0.28 tool, naming the file and the new name', () => {
    const resolve = resolveWith(
      { user: legacyDeny },
      { fatal: true, trusted: true },
    );
    expect(resolve).toThrow(
      /^fatal: Settings name 0\.28 tools:\n {2}\S*settings\.json: permissions\.deny\[0\]: `run_shell_command` is a 0\.28 tool name; use `Bash` instead\.$/,
    );
  });

  it('checks project settings only when the project is trusted', () => {
    expect(
      resolveWith({ project: legacyDeny }, { fatal: true, trusted: true }),
    ).toThrow(/permissions\.deny\[0\]/);
    expect(
      resolveWith({ project: legacyDeny }, { fatal: true, trusted: false }),
    ).not.toThrow();
  });

  it('leaves command readers, which have no fatal error factory, alone', () => {
    expect(
      resolveWith({ user: legacyDeny }, { fatal: false, trusted: true }),
    ).not.toThrow();
  });
});

describe('prepareQwenSettings', () => {
  it('installs a factory that creates Qwen settings services', async () => {
    const restore = vi.fn();
    factory.set.mockReturnValueOnce(restore);

    expect(await prepareQwenSettings()).toBe(restore);
    const create = factory.set.mock.calls[0]![0];
    expect(create()).toBeInstanceOf(QwenSettingsService);
  });

  describe('outside a headless run', () => {
    const stdinTTY = process.stdin.isTTY;
    const stdoutTTY = process.stdout.isTTY;
    beforeEach(() => {
      vi.stubEnv('CI', '');
      vi.stubEnv('GITHUB_ACTIONS', '');
      process.stdin.isTTY = true;
      process.stdout.isTTY = true;
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      process.stdin.isTTY = stdinTTY;
      process.stdout.isTTY = stdoutTTY;
    });

    const createdOptions = async (
      explicitHeadless: boolean,
    ): Promise<unknown> => {
      factory.set.mockClear();
      await prepareQwenSettings({ cliModel: 'undeclared', explicitHeadless });
      const service = factory.set.mock.calls[0]![0]() as QwenSettingsService;
      return (service as unknown as { options: unknown }).options;
    };

    it('passes the id and environment auth on only when the run is headless', async () => {
      expect(await createdOptions(true)).toEqual({
        cliModel: 'undeclared',
        envAuth: true,
      });
      expect(await createdOptions(false)).toEqual({
        cliModel: undefined,
        envAuth: false,
      });
      vi.stubEnv('CI', 'true');
      expect(await createdOptions(false)).toEqual({
        cliModel: 'undeclared',
        envAuth: true,
      });
    });
  });
});
