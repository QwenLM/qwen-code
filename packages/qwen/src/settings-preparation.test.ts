/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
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

  it('migrates user settings additively on disk while adapting project settings in memory only', () => {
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
  "tools": { "approvalMode": "plan" },
  "security": { "allowedHttpHookUrls": ["https://hooks.example.com/*"] }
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
      expect(migratedDiskText).toContain('"defaultMode": "acceptEdits"');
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
        (userSettings['permissions'] as Record<string, unknown>)['defaultMode'],
      ).toBe('acceptEdits');
      expect(userSettings['skills']).toEqual({ enabled: true });

      expect(
        (projectSettings['permissions'] as Record<string, unknown>)[
          'defaultMode'
        ],
      ).toBe('plan');
      expect(projectSettings['allowedHttpHookUrls']).toEqual([
        'https://hooks.example.com/*',
      ]);

      // Project settings file on disk remains byte-for-byte untouched
      expect(readFileSync(projectSettingsPath, 'utf8')).toBe(projectOriginal);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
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
});
