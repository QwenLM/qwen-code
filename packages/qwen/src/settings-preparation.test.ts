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
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SettingsService } from '@qwen-code/resource';
import {
  type LoadedSettings,
  type LoadedSettingsFile,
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
  it('leaves usage statistics on by default', () => {
    const schema = new QwenSettingsService().getSchema(
      defaults,
    ) as SettingsSchemaType;

    expect(schema.privacy.properties.usageStatisticsEnabled.default).toBe(true);
    expect(
      (
        schema.permissions.properties.additionalDirectories as {
          mergeStrategy?: string;
        }
      ).mergeStrategy,
    ).toBe('concat');
  });

  it('adapts user and project settings in memory and leaves the files alone', () => {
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

      expect(readFileSync(userSettingsPath, 'utf8')).toBe(userOriginal);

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

  it('concatenates additionalDirectories across user, trusted project/local, and flag layers and excludes untrusted layers', () => {
    const root = mkdtempSync(join(tmpdir(), 'qwen-settings-concat-dirs-'));
    try {
      const userDir = join(root, 'home', '.qwen');
      const projectDir = join(root, 'repo');
      const projectConfigDir = join(projectDir, '.qwen');
      mkdirSync(userDir, { recursive: true });
      mkdirSync(projectConfigDir, { recursive: true });

      writeFileSync(
        join(userDir, 'settings.json'),
        JSON.stringify({ context: { includeDirectories: ['/u'] } }),
      );
      writeFileSync(
        join(projectConfigDir, 'settings.json'),
        JSON.stringify({ context: { includeDirectories: ['/w'] } }),
      );
      writeFileSync(
        join(projectConfigDir, 'settings.local.json'),
        JSON.stringify({ context: { includeDirectories: ['/l'] } }),
      );

      const resolveWithTrust = (trusted: boolean) => {
        const service = new QwenSettingsService();
        service.configureDefaults(
          {
            schema: {},
            validation: {
              safeParse: (data: unknown) => ({ success: true, data }),
            },
          } as unknown as Parameters<SettingsService['configureDefaults']>[0],
          { resolveTrust: () => trusted, recomputeTrust: false },
        );
        service.initialize({
          userConfigDir: userDir,
          projectConfigDirName: '.qwen',
        });
        return service.resolve({
          projectPath: projectDir,
          flagSettings: { permissions: { additionalDirectories: ['/f'] } },
        });
      };

      expect(
        resolveWithTrust(true).merged.permissions?.additionalDirectories,
      ).toEqual(['/u', '/w', '/l', '/f']);
      expect(
        resolveWithTrust(false).merged.permissions?.additionalDirectories,
      ).toEqual(['/u', '/f']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('drops equal copies of providers at startup and writes nothing else', () => {
    const root = mkdtempSync(join(tmpdir(), 'qwen-settings-providers-'));
    try {
      const file = join(root, 'settings.json');
      const start = (settings: object) => {
        writeFileSync(file, `// mine\n${JSON.stringify(settings)}`);
        new QwenSettingsService().initialize({ userConfigDir: root });
        const text = readFileSync(file, 'utf8');
        expect(text).toContain('// mine');
        return JSON.parse(text.replace('// mine', ''));
      };
      const legacy = {
        modelProviders: {
          openai: [{ id: 'm', baseUrl: 'http://127.0.0.1:1', envKey: 'KEY' }],
        },
        fastModel: 'm',
        tools: { approvalMode: 'yolo' },
      };
      const copy = {
        protocol: 'openai',
        baseUrl: 'http://127.0.0.1:1',
        apiKey: '${KEY}',
        model: 'm',
        models: [{ model: 'm' }],
        routing: { utility: 'm', session_title: 'm', summary: 'm' },
      };
      expect(start(legacy)).toEqual(legacy);
      expect(start({ ...legacy, providers: { openai: copy } })).toEqual(legacy);
      const providers = { openai: { ...copy, model: 'other' } };
      expect(start({ ...legacy, providers })).toEqual({ ...legacy, providers });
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

  it('resolves the OPENAI_* provider without a user settings file and omits it from user settings providers', () => {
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
      expect(user.providers).toBeUndefined();
      expect(service.resolveEnvOpenAIProvider()).toMatchObject({
        apiKey: 'sk-env',
        models: [{ model: 'env-model' }, { model: 'undeclared' }],
      });
      expect(existsSync(join(userDir, 'settings.json'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reads OPENAI_* from the user .env under the environment', () => {
    const root = mkdtempSync(join(tmpdir(), 'qwen-settings-env-file-'));
    try {
      vi.stubEnv('OPENAI_API_KEY', undefined);
      vi.stubEnv('OPENAI_BASE_URL', undefined);
      vi.stubEnv('OPENAI_MODEL', 'process-model');
      const userDir = join(root, 'home', '.qwen');
      mkdirSync(userDir, { recursive: true });
      writeFileSync(
        join(userDir, '.env'),
        'OPENAI_API_KEY=sk-file\nOPENAI_BASE_URL=http://127.0.0.1:1/v1\nOPENAI_MODEL=file-model\n',
      );
      const service = new QwenSettingsService({ envAuth: true });
      service.initialize({ userConfigDir: userDir });

      const user = JSON.parse(service.peekUserSettingsSource()!.read()!);
      expect(user.providers).toBeUndefined();
      expect(service.resolveEnvOpenAIProvider()).toMatchObject({
        baseUrl: 'http://127.0.0.1:1/v1',
        apiKey: 'sk-file',
        model: 'process-model',
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('QwenSettingsService usage statistics', () => {
  const ENV = 'QWEN_USAGE_STATISTICS_ENABLED';
  let root: string;
  let userFile: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'qwen-settings-usage-'));
    userFile = join(root, 'home', '.qwen', 'settings.json');
    mkdirSync(join(root, 'home', '.qwen'), { recursive: true });
    mkdirSync(join(root, 'repo', '.qwen'), { recursive: true });
    vi.stubEnv(ENV, undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  const text = (enabled?: boolean) =>
    JSON.stringify(
      enabled === undefined
        ? {}
        : { privacy: { usageStatisticsEnabled: enabled } },
    );

  /** `dotEnv` is what the kernel's .env loading puts into process.env. */
  function resolveSettings(
    setting?: boolean,
    dotEnv?: string,
    projectPath = join(root, 'repo'),
  ): LoadedSettings {
    writeFileSync(userFile, text(setting));
    const service = new QwenSettingsService();
    service.configureDefaults(
      {
        schema: {},
        validation: { safeParse: (data: unknown) => ({ success: true, data }) },
      } as unknown as Parameters<SettingsService['configureDefaults']>[0],
      {
        resolveTrust: () => true,
        mergeSettings: (user) =>
          ({
            privacy: { usageStatisticsEnabled: true, ...user.privacy },
          }) as LoadedSettings['merged'],
        loadEnvironment: () => {
          if (dotEnv !== undefined) process.env[ENV] ??= dotEnv;
        },
      },
    );
    service.initialize({ userConfigDir: join(root, 'home', '.qwen') });
    return service.resolve({ projectPath });
  }

  const enabled = (settings: LoadedSettings) =>
    settings.merged.privacy.usageStatisticsEnabled;

  it.each([
    [undefined, undefined, true],
    [undefined, false, false],
    ['true', false, true],
    ['1', false, true],
    ['false', true, false],
    ['0', true, false],
    ['', true, false],
    ['TRUE', true, false],
  ])('resolves %j over the setting %j to %j', (env, setting, expected) => {
    vi.stubEnv(ENV, env);
    expect(enabled(resolveSettings(setting))).toBe(expected);
  });

  it('applies a value the .env brings in, also after a reload', () => {
    const settings = resolveSettings(true, 'false');
    expect(enabled(settings)).toBe(false);
    expect(settings.getSnapshot().merged.privacy.usageStatisticsEnabled).toBe(
      false,
    );

    writeFileSync(userFile, `${text(true)}\n`);
    settings.reload();
    expect(enabled(settings)).toBe(false);
  });

  it.each([
    ['true', 'false', false],
    ['false', 'true', false],
    [undefined, 'false', false],
    ['true', undefined, true],
  ])(
    'with %j in the project .env and %j in the user .env, resolves to %j',
    (project, user, expected) => {
      if (user) {
        writeFileSync(join(root, 'home', '.qwen', '.env'), `${ENV}=${user}\n`);
      }
      expect(enabled(resolveSettings(undefined, project))).toBe(expected);
    },
  );

  it('never writes the override to disk', () => {
    const settings = resolveSettings(true, 'false');
    expect(readFileSync(userFile, 'utf8')).toBe(text(true));

    settings.setValue('user', ['general', 'language'], 'zh');
    expect(JSON.parse(readFileSync(userFile, 'utf8')).privacy).toEqual({
      usageStatisticsEnabled: true,
    });
    expect(enabled(settings)).toBe(false);
  });

  describe('launched in a project with its own .env', () => {
    const launchWith = (line: string) => {
      const launch = join(root, 'launch');
      mkdirSync(join(launch, '.qwen'), { recursive: true });
      writeFileSync(join(launch, '.qwen', '.env'), `${line}\n`);
      vi.spyOn(process, 'cwd').mockReturnValue(launch);
      vi.stubEnv('HOME', join(root, 'home'));
      vi.stubEnv('USERPROFILE', join(root, 'home'));
    };

    it.each([
      [undefined, `${ENV}=false`, false],
      [undefined, 'QWEN_TELEMETRY_DISABLED=1', false],
      [undefined, 'QWEN_TELEMETRY_DISABLED=0', true],
      ['true', `${ENV}=false`, true],
    ])(
      'with %j in the shell and %j there, a host resolves to %j',
      (shell, line, expected) => {
        vi.stubEnv(ENV, shell);
        launchWith(line);
        expect(
          enabled(resolveSettings(true, undefined, join(root, 'home'))),
        ).toBe(expected);
      },
    );

    it('takes no opt-in for a host', () => {
      launchWith(`${ENV}=true`);
      expect(
        enabled(resolveSettings(false, undefined, join(root, 'home'))),
      ).toBe(false);
    });

    it('does not carry the opt-out into another project', () => {
      launchWith(`${ENV}=false`);
      expect(enabled(resolveSettings(true))).toBe(true);
      expect(process.env[ENV]).toBeUndefined();
    });
  });
});

describe('QwenSettingsService 0.28 tool names', () => {
  const rules = {
    schema: {},
    validation: { safeParse: (data: unknown) => ({ success: true, data }) },
  } as unknown as Parameters<SettingsService['configureDefaults']>[0];

  const onWriteError = vi.fn();

  function resolveWith(
    files: { user?: object; project?: object },
    context: { fatal: boolean; trusted: boolean },
    flagSettings?: object,
  ): () => LoadedSettings {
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
      // Sessions adopt trust explicitly instead of recomputing it.
      recomputeTrust: false,
      onWriteError,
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
    return () =>
      service.resolve({
        projectPath: projectDir,
        ...(flagSettings ? { flagSettings } : {}),
      });
  }

  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
    onWriteError.mockReset();
  });

  const legacyDeny = { permissions: { deny: ['run_shell_command'] } };

  it('rejects a session whose settings name a 0.28 tool, naming the file and the new name', () => {
    const resolve = resolveWith(
      { user: legacyDeny },
      { fatal: true, trusted: true },
    );
    expect(resolve).toThrow(
      /^fatal: Settings name 0\.28 tools:\n {2}user settings \(\S*settings\.json\): permissions\.deny\[0\]: `run_shell_command` is a 0\.28 tool name; use `Bash` instead\.$/,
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
    const settings = resolveWith({}, { fatal: false, trusted: true })();
    expect(
      settings.setValue('user', ['permissions', 'deny'], ['run_shell_command']),
    ).toBe(true);
  });

  it('names inline --settings as such', () => {
    expect(resolveWith({}, { fatal: true, trusted: true }, legacyDeny)).toThrow(
      /\n {2}--settings: permissions\.deny\[0\]/,
    );
  });

  it('keeps the applied settings when a reload brings in a 0.28 name', () => {
    const settings = resolveWith(
      { user: { permissions: { deny: ['Bash'] } } },
      { fatal: true, trusted: true },
    )();
    writeFileSync(
      settings.user.path,
      JSON.stringify({ permissions: { deny: ['run_shell_command'] } }),
    );

    expect(() => settings.reload()).toThrow(
      /user settings \(\S*settings\.json\): permissions\.deny\[0\]: `run_shell_command`/,
    );
    expect(settings.merged.permissions?.deny).toEqual(['Bash']);
  });

  it('refuses to write a 0.28 name and leaves the file as it was', () => {
    const settings = resolveWith(
      { user: { permissions: { deny: ['Bash'] } } },
      { fatal: true, trusted: true },
    )();
    const before = readFileSync(settings.user.path, 'utf8');

    expect(
      settings.setValue('user', ['permissions', 'deny'], ['run_shell_command']),
    ).toBe(false);
    expect(
      settings.setValue(
        'user',
        ['hooks', 'PreToolUse'],
        [{ matcher: '^write_file$', hooks: [] }],
      ),
    ).toBe(false);
    expect(readFileSync(settings.user.path, 'utf8')).toBe(before);
    expect(onWriteError).toHaveBeenCalledWith(
      'save',
      expect.objectContaining({
        message: expect.stringContaining(
          'user settings: permissions.deny[0]: `run_shell_command`',
        ),
      }),
    );
    expect(settings.setValue('user', ['permissions', 'deny'], ['Read'])).toBe(
      true,
    );
  });

  it('refuses to trust a folder whose project settings name a 0.28 tool', () => {
    const settings = resolveWith(
      { user: {}, project: legacyDeny },
      { fatal: true, trusted: false },
    )();
    const projectRoot = resolve(settings.local.path, '..', '..');
    const before = readFileSync(settings.user.path, 'utf8');

    // What the folder trust dialog writes; it exits 52 when the write fails.
    expect(
      settings.updateValue('user', 'permissions.trustDirectories', () => [
        projectRoot,
      ]),
    ).toBe(false);
    expect(readFileSync(settings.user.path, 'utf8')).toBe(before);
    expect(onWriteError).toHaveBeenCalledWith(
      'save',
      expect.objectContaining({
        message: expect.stringMatching(
          /project settings \(\S*settings\.json\): permissions\.deny\[0\]/,
        ),
      }),
    );
    // Trusting another folder is still fine.
    expect(
      settings.updateValue('user', 'permissions.trustDirectories', () => [
        resolve(projectRoot, 'elsewhere'),
      ]),
    ).toBe(true);

    expect(() => settings.setTrusted(true)).toThrow(/project settings/);
    expect(settings.isTrusted).toBe(false);
    expect(settings.merged.permissions?.deny).toBeUndefined();
  });

  it('trusts a folder whose project settings use current names', () => {
    const settings = resolveWith(
      { project: { permissions: { deny: ['Bash'] } } },
      { fatal: true, trusted: false },
    )();

    settings.setTrusted(true);

    expect(settings.isTrusted).toBe(true);
    expect(settings.merged.permissions?.deny).toEqual(['Bash']);
  });

  it('guards a projection resolved before the service had its rules', () => {
    const root = mkdtempSync(join(tmpdir(), 'qwen-settings-refresh-'));
    roots.push(root);
    const userDir = join(root, 'home', '.qwen');
    const projectDir = join(root, 'repo');
    mkdirSync(userDir, { recursive: true });
    mkdirSync(join(projectDir, '.qwen'), { recursive: true });
    writeFileSync(join(userDir, 'settings.json'), '{}');
    const projectFile = join(projectDir, '.qwen', 'settings.json');
    writeFileSync(projectFile, '{}');
    const service = new QwenSettingsService();
    service.initialize({
      userConfigDir: userDir,
      projectConfigDirName: '.qwen',
    });
    const settings = service.resolve({ projectPath: projectDir });
    service.configureDefaults(rules, {
      resolveTrust: () => false,
      recomputeTrust: false,
      onWriteError,
      createFatalError: (message: string) => new Error(`fatal: ${message}`),
    });

    settings.refreshSettingsRules();

    expect(
      settings.setValue('user', ['permissions', 'deny'], ['run_shell_command']),
    ).toBe(false);
    settings.setTrusted(true);
    writeFileSync(projectFile, JSON.stringify(legacyDeny));
    expect(() => settings.reload()).toThrow(/project settings/);
    expect(settings.merged.permissions?.deny).toBeUndefined();
  });

  it('rejects new flag settings that name a 0.28 tool', () => {
    const settings = resolveWith({}, { fatal: true, trusted: true })();
    const flag = {
      path: '<flag>',
      settings: legacyDeny,
      originalSettings: legacyDeny,
      readOnly: true,
    } as unknown as LoadedSettingsFile;

    expect(() => settings.setFlagSettings(flag)).toThrow(
      /--settings: permissions\.deny\[0\]/,
    );
    expect(settings.merged.permissions?.deny).toBeUndefined();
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
      // Leave out the environment so a failure cannot print it.
      const { env: _env, ...options } = (
        service as unknown as { options: Record<string, unknown> }
      ).options;
      return options;
    };

    it('keeps cliModel headless-only while enabling envAuth for interactive runs', async () => {
      expect(await createdOptions(true)).toEqual({
        cliModel: 'undeclared',
        envAuth: true,
        legacyFolderTrust: false,
      });
      expect(await createdOptions(false)).toEqual({
        cliModel: undefined,
        envAuth: true,
        legacyFolderTrust: false,
      });
      vi.stubEnv('CI', 'true');
      expect(await createdOptions(false)).toEqual({
        cliModel: 'undeclared',
        envAuth: true,
        legacyFolderTrust: false,
      });
    });
  });

  it('follows the 0.x folder trust only in a child the daemon started', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qwen-settings-trust-'));
    try {
      writeFileSync(
        join(root, 'settings.json'),
        '{ "security": { "folderTrust": { "enabled": true } } }',
      );
      vi.stubEnv('QWEN_CODE_TRUSTED_FOLDERS_PATH', '');
      vi.stubEnv('QWEN_HOME', root);
      const resolveTrust = async () => {
        factory.set.mockClear();
        await prepareQwenSettings();
        const service = factory.set.mock.calls[0]![0]() as QwenSettingsService;
        const loadEnvironment = vi.fn();
        service.configureDefaults(
          {
            schema: {},
            validation: {
              safeParse: (data: unknown) => ({ success: true, data }),
            },
          } as unknown as Parameters<SettingsService['configureDefaults']>[0],
          // The kernel trusts every folder in a headless run.
          {
            resolveTrust: () => true,
            mergeSettings: () =>
              ({
                security: { folderTrust: { enabled: false } },
              }) as LoadedSettings['merged'],
            loadEnvironment,
            environment: {},
          },
        );
        service.initialize({ userConfigDir: root });
        const { isTrusted, merged } = service.resolve({ projectPath: root });
        return {
          isTrusted,
          enabled: merged.security?.folderTrust?.enabled,
          environmentTrust: loadEnvironment.mock.calls[0]![2],
        };
      };

      expect(await resolveTrust()).toEqual({
        isTrusted: true,
        enabled: false,
        environmentTrust: undefined,
      });
      vi.stubEnv('QWEN_CODE_PRIVATE_ACP_CAPABILITY', 'secret');
      expect(await resolveTrust()).toEqual({
        isTrusted: false,
        enabled: true,
        environmentTrust: false,
      });
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('gives services the environment from before the CLI loads a .env', async () => {
    vi.stubEnv('OPENAI_BASE_URL', 'http://user.example/v1');
    factory.set.mockClear();
    await prepareQwenSettings();
    // As a project .qwen/.env loaded into process.env later would.
    vi.stubEnv('OPENAI_BASE_URL', 'http://project.example/v1');
    const service = factory.set.mock.calls[0]![0]() as QwenSettingsService;
    const { env } = (
      service as unknown as {
        options: { env: Record<string, string | undefined> };
      }
    ).options;
    expect(env['OPENAI_BASE_URL']).toBe('http://user.example/v1');
    vi.unstubAllEnvs();
  });
});
