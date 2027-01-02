/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LoadedSettingsFile, SettingsService } from '@qwen-code/resource';
import { describe, expect, it } from 'vitest';
import { QwenSettingsService } from './settings-preparation.js';

function createFixture(trusted = true) {
  const root = mkdtempSync(join(tmpdir(), 'qwen-aux-routing-'));
  const userDir = join(root, 'home', '.qwen');
  const projectDir = join(root, 'repo');
  const userFile = join(userDir, 'settings.json');
  const projectFile = join(projectDir, '.qwen', 'settings.json');
  mkdirSync(userDir, { recursive: true });
  mkdirSync(join(projectDir, '.qwen'), { recursive: true });

  const resolve = () => {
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
    return service.resolve({ projectPath: projectDir });
  };

  return {
    root,
    userFile,
    projectFile,
    resolve,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

describe('QwenSettingsService auxiliary model routing hot-sync', () => {
  it('projects workspace fastModel and compactionModel onto user providers and hot-syncs across reload and unset', () => {
    const fixture = createFixture(true);
    try {
      const baseUser = {
        modelProviders: {
          openai: [
            { id: 'gpt-4o', baseUrl: 'https://api.example/v1', envKey: 'K' },
            {
              id: 'gpt-4o-mini',
              baseUrl: 'https://api.example/v1',
              envKey: 'K',
            },
          ],
          anthropic: [
            {
              id: 'claude-haiku',
              baseUrl: 'https://anthropic.example/v1',
              envKey: 'A',
            },
          ],
        },
        fastModel: 'openai:gpt-4o',
      };
      writeFileSync(fixture.userFile, JSON.stringify(baseUser));
      writeFileSync(
        fixture.projectFile,
        JSON.stringify({
          fastModel: 'anthropic:claude-haiku',
          compactionModel: 'openai:gpt-4o-mini',
        }),
      );

      const loaded = fixture.resolve();
      const providers = () =>
        loaded.merged.providers as Record<
          string,
          { routing?: Record<string, string> }
        >;

      // Workspace fastModel overrides user fastModel (clearing openai fast routing)
      // and projects workspace compactionModel onto openai without polluting project.settings.providers.
      expect(loaded.project.settings.providers).toBeUndefined();
      expect(providers()['anthropic']?.routing).toEqual({
        utility: 'claude-haiku',
        session_title: 'claude-haiku',
        summary: 'claude-haiku',
      });
      expect(providers()['openai']?.routing).toEqual({
        compact: 'gpt-4o-mini',
      });

      // Hot-update workspace settings on disk and reload.
      writeFileSync(
        fixture.projectFile,
        JSON.stringify({
          fastModel: 'openai:gpt-4o-mini',
        }),
      );
      loaded.reload({ rejectInvalid: true });

      expect(providers()['anthropic']?.routing).toBeUndefined();
      expect(providers()['openai']?.routing).toEqual({
        utility: 'gpt-4o-mini',
        session_title: 'gpt-4o-mini',
        summary: 'gpt-4o-mini',
      });

      // Unset workspace fastModel -> falls back to user fastModel.
      writeFileSync(fixture.projectFile, JSON.stringify({}));
      loaded.reload({ rejectInvalid: true });

      expect(providers()['openai']?.routing).toEqual({
        utility: 'gpt-4o',
        session_title: 'gpt-4o',
        summary: 'gpt-4o',
      });

      // Unset user fastModel -> clears routing completely.
      writeFileSync(
        fixture.userFile,
        JSON.stringify({ modelProviders: baseUser.modelProviders }),
      );
      loaded.reload({ rejectInvalid: true });

      expect(providers()['openai']?.routing).toBeUndefined();
    } finally {
      fixture.cleanup();
    }
  });

  it('ignores workspace settings.json and settings.local.json auxiliary models when the workspace is untrusted', () => {
    const fixture = createFixture(false);
    try {
      const localFile = join(
        fixture.root,
        'repo',
        '.qwen',
        'settings.local.json',
      );
      writeFileSync(
        fixture.userFile,
        JSON.stringify({
          modelProviders: {
            openai: [
              { id: 'gpt-4o', baseUrl: 'https://api.example/v1', envKey: 'K' },
              {
                id: 'gpt-4o-mini',
                baseUrl: 'https://api.example/v1',
                envKey: 'K',
              },
            ],
          },
          fastModel: 'openai:gpt-4o',
        }),
      );
      writeFileSync(
        fixture.projectFile,
        JSON.stringify({
          fastModel: 'openai:gpt-4o-mini',
          compactionModel: 'openai:gpt-4o-mini',
        }),
      );
      writeFileSync(
        localFile,
        JSON.stringify({
          fastModel: 'openai:gpt-4o-mini',
          compactionModel: 'openai:gpt-4o-mini',
        }),
      );

      const loaded = fixture.resolve();
      const providers = loaded.merged.providers as Record<
        string,
        { routing?: Record<string, string> }
      >;
      expect(providers['openai']?.routing).toEqual({
        utility: 'gpt-4o',
        session_title: 'gpt-4o',
        summary: 'gpt-4o',
      });
    } finally {
      fixture.cleanup();
    }
  });

  it('preserves explicit routing at higher scopes while projecting project fastModel to remaining purposes', () => {
    const fixture = createFixture(true);
    try {
      const localFile = join(
        fixture.root,
        'repo',
        '.qwen',
        'settings.local.json',
      );
      writeFileSync(
        fixture.userFile,
        JSON.stringify({
          modelProviders: {
            openai: [
              { id: 'gpt-4o', baseUrl: 'https://api.example/v1', envKey: 'K' },
              {
                id: 'gpt-4o-mini',
                baseUrl: 'https://api.example/v1',
                envKey: 'K',
              },
            ],
          },
        }),
      );
      writeFileSync(
        fixture.projectFile,
        JSON.stringify({
          fastModel: 'openai:gpt-4o-mini',
        }),
      );
      writeFileSync(
        localFile,
        JSON.stringify({
          providers: {
            openai: {
              protocol: 'openai',
              baseUrl: 'https://api.example/v1',
              apiKey: '${K}',
              models: [{ model: 'gpt-4o' }, { model: 'gpt-4o-mini' }],
              routing: { summary: 'gpt-4o' },
            },
          },
        }),
      );

      const loaded = fixture.resolve();
      const providers = loaded.merged.providers as Record<
        string,
        { routing?: Record<string, string> }
      >;
      expect(providers['openai']?.routing).toEqual({
        summary: 'gpt-4o',
        utility: 'gpt-4o-mini',
        session_title: 'gpt-4o-mini',
      });
    } finally {
      fixture.cleanup();
    }
  });

  it('clears lower-layer derived routing when workspace explicitly disables fastModel with an empty string', () => {
    const fixture = createFixture(true);
    try {
      writeFileSync(
        fixture.userFile,
        JSON.stringify({
          modelProviders: {
            openai: [
              { id: 'gpt-4o', baseUrl: 'https://api.example/v1', envKey: 'K' },
              {
                id: 'gpt-4o-mini',
                baseUrl: 'https://api.example/v1',
                envKey: 'K',
              },
            ],
          },
          fastModel: 'openai:gpt-4o',
          compactionModel: 'openai:gpt-4o-mini',
        }),
      );
      writeFileSync(
        fixture.projectFile,
        JSON.stringify({
          fastModel: '',
        }),
      );

      const loaded = fixture.resolve();
      const providers = loaded.merged.providers as Record<
        string,
        { routing?: Record<string, string> }
      >;
      expect(providers['openai']?.routing).toEqual({
        compact: 'gpt-4o-mini',
      });
    } finally {
      fixture.cleanup();
    }
  });

  it('allows a higher-layer fastModel to override lower-layer explicit provider routing', () => {
    const fixture = createFixture(true);
    try {
      const localFile = join(
        fixture.root,
        'repo',
        '.qwen',
        'settings.local.json',
      );
      writeFileSync(
        fixture.userFile,
        JSON.stringify({
          modelProviders: {
            openai: [
              { id: 'gpt-4o', baseUrl: 'https://api.example/v1', envKey: 'K' },
              {
                id: 'gpt-4o-mini',
                baseUrl: 'https://api.example/v1',
                envKey: 'K',
              },
            ],
          },
        }),
      );
      writeFileSync(
        fixture.projectFile,
        JSON.stringify({
          providers: {
            openai: {
              protocol: 'openai',
              baseUrl: 'https://api.example/v1',
              apiKey: '${K}',
              models: [{ model: 'gpt-4o' }, { model: 'gpt-4o-mini' }],
              routing: { utility: 'gpt-4o-mini' },
            },
          },
        }),
      );
      writeFileSync(
        localFile,
        JSON.stringify({
          fastModel: 'openai:gpt-4o',
        }),
      );

      const loaded = fixture.resolve();
      const providers = loaded.merged.providers as Record<
        string,
        { routing?: Record<string, string> }
      >;
      expect(providers['openai']?.routing).toEqual({
        utility: 'gpt-4o',
        session_title: 'gpt-4o',
        summary: 'gpt-4o',
      });
    } finally {
      fixture.cleanup();
    }
  });

  it('preserves lower-layer routing when a higher-layer selector is unresolvable', () => {
    const fixture = createFixture(true);
    try {
      writeFileSync(
        fixture.userFile,
        JSON.stringify({
          modelProviders: {
            openai: [
              { id: 'gpt-4o', baseUrl: 'https://api.example/v1', envKey: 'K' },
              {
                id: 'gpt-4o-mini',
                baseUrl: 'https://api.example/v1',
                envKey: 'K',
              },
            ],
          },
          fastModel: 'openai:gpt-4o',
          compactionModel: 'openai:gpt-4o-mini',
        }),
      );
      writeFileSync(
        fixture.projectFile,
        JSON.stringify({
          fastModel: 'openai:gpt-5-nonexistent',
          compactionModel: 'qwen-subscription:qwen3-max',
        }),
      );

      const loaded = fixture.resolve();
      const providers = loaded.merged.providers as Record<
        string,
        { routing?: Record<string, string> }
      >;
      expect(providers['openai']?.routing).toEqual({
        utility: 'gpt-4o',
        session_title: 'gpt-4o',
        summary: 'gpt-4o',
        compact: 'gpt-4o-mini',
      });
    } finally {
      fixture.cleanup();
    }
  });

  it('preserves same-layer explicit routing, removal-path explicit routing, flag precedence, and existing project providers', () => {
    const fixture = createFixture(true);
    try {
      const localFile = join(
        fixture.root,
        'repo',
        '.qwen',
        'settings.local.json',
      );
      writeFileSync(
        fixture.userFile,
        JSON.stringify({
          modelProviders: {
            openai: [
              { id: 'gpt-4o', baseUrl: 'https://api.example/v1', envKey: 'K' },
              {
                id: 'gpt-4o-mini',
                baseUrl: 'https://api.example/v1',
                envKey: 'K',
              },
            ],
          },
          fastModel: 'openai:gpt-4o',
        }),
      );
      writeFileSync(
        fixture.projectFile,
        JSON.stringify({
          providers: {
            anthropic: {
              protocol: 'anthropic',
              baseUrl: 'https://anthropic.example/v1',
              apiKey: '${A}',
              models: [{ model: 'claude-haiku' }],
            },
            openai: {
              protocol: 'openai',
              baseUrl: 'https://api.example/v1',
              apiKey: '${K}',
              models: [{ model: 'gpt-4o' }, { model: 'gpt-4o-mini' }],
              routing: { utility: 'gpt-4o', summary: 'gpt-4o' },
            },
          },
          fastModel: 'openai:gpt-4o-mini',
        }),
      );

      // 1. Same-layer explicit routing (utility/summary = gpt-4o) survives same-layer fastModel (gpt-4o-mini).
      const loaded = fixture.resolve();
      const providers = () =>
        loaded.merged.providers as Record<
          string,
          { routing?: Record<string, string> }
        >;
      expect(providers()['openai']?.routing).toEqual({
        utility: 'gpt-4o',
        summary: 'gpt-4o',
        session_title: 'gpt-4o-mini',
      });

      // 2. Removal-path explicit guard: local sets fastModel to another provider (anthropic),
      // while project explicitly pinned openai.routing.utility/summary = gpt-4o.
      writeFileSync(
        localFile,
        JSON.stringify({
          fastModel: 'anthropic:claude-haiku',
        }),
      );
      loaded.reload({ rejectInvalid: true });
      expect(providers()['openai']?.routing).toEqual({
        utility: 'gpt-4o',
        summary: 'gpt-4o',
      });
      expect(providers()['anthropic']?.routing).toEqual({
        utility: 'claude-haiku',
        session_title: 'claude-haiku',
        summary: 'claude-haiku',
      });
      // Cross-layer projection onto anthropic must not mutate project.settings.providers.
      expect(
        (
          loaded.project.settings.providers as Record<
            string,
            { routing?: Record<string, string> }
          >
        )?.['anthropic']?.routing,
      ).toBeUndefined();

      // 3. Flag layer overrides local fastModel and project openai routing without mutating project layer.
      const flagData = { fastModel: 'openai:gpt-4o-mini' };
      loaded.setFlagSettings({
        path: '<flag>',
        settings: flagData,
        originalSettings: flagData,
        readOnly: true,
      } as unknown as LoadedSettingsFile);
      expect(providers()['anthropic']?.routing).toBeUndefined();
      expect(providers()['openai']?.routing).toEqual({
        utility: 'gpt-4o-mini',
        session_title: 'gpt-4o-mini',
        summary: 'gpt-4o-mini',
      });
      expect(
        (
          loaded.project.settings.providers as Record<
            string,
            { routing?: Record<string, string> }
          >
        )?.['openai']?.routing,
      ).toEqual({
        utility: 'gpt-4o',
        summary: 'gpt-4o',
        session_title: 'gpt-4o-mini',
      });
    } finally {
      fixture.cleanup();
    }
  });

  it('removes lower-layer derived compact routing when a higher layer moves compactionModel to another provider', () => {
    const fixture = createFixture(true);
    try {
      writeFileSync(
        fixture.userFile,
        JSON.stringify({
          modelProviders: {
            openai: [
              { id: 'gpt-4o', baseUrl: 'https://api.example/v1', envKey: 'K' },
              {
                id: 'gpt-4o-mini',
                baseUrl: 'https://api.example/v1',
                envKey: 'K',
              },
            ],
            anthropic: [
              {
                id: 'claude-haiku',
                baseUrl: 'https://anthropic.example/v1',
                envKey: 'A',
              },
            ],
          },
          compactionModel: 'openai:gpt-4o-mini',
        }),
      );
      writeFileSync(
        fixture.projectFile,
        JSON.stringify({
          compactionModel: 'anthropic:claude-haiku',
        }),
      );

      const loaded = fixture.resolve();
      const providers = loaded.merged.providers as Record<
        string,
        { routing?: Record<string, string> }
      >;
      expect(providers['openai']?.routing).toBeUndefined();
      expect(providers['anthropic']?.routing).toEqual({
        compact: 'claude-haiku',
      });
    } finally {
      fixture.cleanup();
    }
  });
});
