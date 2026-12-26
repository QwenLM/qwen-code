/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { listFiles, PackageManager } from '@vscode/vsce';
import { describe, expect, it } from 'vitest';

describe('package.json command metadata', () => {
  function readJson<T>(name: string): T {
    return JSON.parse(readFileSync(new URL(name, import.meta.url), 'utf8'));
  }

  function readManifest(): {
    displayName?: string;
    description?: string;
    contributes: {
      commands: Array<{ command: string; title: string }>;
      views: Record<string, Array<{ id: string; when?: string }>>;
      viewsContainers: {
        activitybar: Array<{ id: string; when?: string }>;
      };
    };
  } {
    return readJson('../package.json');
  }

  function readCatalog(name: string): Record<string, string> {
    return readJson(name);
  }

  /** A localized manifest string must be exactly `%key%`, per vsce. */
  function placeholders(
    value: unknown,
    found = new Set<string>(),
  ): Set<string> {
    if (typeof value === 'string') {
      const match = /^%([^%]+)%$/.exec(value);
      if (match) found.add(match[1]);
    } else if (Array.isArray(value)) {
      for (const item of value) placeholders(item, found);
    } else if (value && typeof value === 'object') {
      for (const item of Object.values(value)) placeholders(item, found);
    }
    return found;
  }

  it('describes focusChat as focusing the chat view', () => {
    const manifest = readManifest();
    const english = readCatalog('../package.nls.json');

    const command = manifest.contributes.commands.find(
      (item) => item.command === 'qwen-code.focusChat',
    );
    const messageKey = command?.title?.match(/^%([^%]+)%$/)?.[1];

    expect(messageKey && english[messageKey]).toBe(
      'Qwen Code: Focus Chat View',
    );
  });

  it('resolves every manifest placeholder in all three catalogs', () => {
    const manifest = readManifest();
    for (const command of manifest.contributes.commands) {
      expect(command).toMatchObject({
        title: expect.stringMatching(/^%[^%]+%$/),
      });
    }
    const required = placeholders(manifest);
    expect(required.size).toBeGreaterThan(0);

    for (const file of [
      '../package.nls.json',
      '../package.nls.zh-cn.json',
      '../package.nls.zh-tw.json',
    ]) {
      const catalog = readCatalog(file);
      for (const key of required) {
        expect(`${file}:${key}:${catalog[key] ?? ''}`).not.toBe(
          `${file}:${key}:`,
        );
      }
    }
  });

  it('keeps the catalogs on the same key set as English', () => {
    const english = Object.keys(readCatalog('../package.nls.json')).sort();
    expect(english.length).toBeGreaterThan(0);

    for (const file of [
      '../package.nls.zh-cn.json',
      '../package.nls.zh-tw.json',
    ]) {
      expect(Object.keys(readCatalog(file)).sort()).toEqual(english);
    }
  });

  it('uses only vsce-supported placeholder keys and resolves them during packaging', async () => {
    const rawManifest = readManifest();
    const required = placeholders(rawManifest);
    expect(required.size).toBeGreaterThan(0);

    // vsce's patchNLS matches /^%([\w\d.]+)%$/i and leaves hyphenated keys unpatched.
    for (const key of required) {
      expect(key).toMatch(/^[\w\d.]+$/);
    }

    const vscePackagePath = resolve(
      dirname(createRequire(import.meta.url).resolve('@vscode/vsce')),
      'package.js',
    );
    const { readManifest: readVsceManifest } = (await import(
      pathToFileURL(vscePackagePath).href
    )) as {
      readManifest: (
        cwd: string,
        nls?: boolean,
      ) => Promise<{
        displayName?: string;
        description?: string;
        contributes?: {
          commands?: Array<{ command: string; title: string }>;
        };
      }>;
    };

    const packaged = await readVsceManifest(
      resolve(import.meta.dirname, '..'),
      true,
    );
    expect(packaged.displayName).toBe('Qwen Code Companion');
    expect(packaged.description).toBe(
      'Enable Qwen Code with direct access to your VS Code workspace.',
    );
    expect(placeholders(packaged)).toEqual(new Set());

    const commands = packaged.contributes?.commands ?? [];
    expect(commands.length).toBe(rawManifest.contributes.commands.length);
    for (const command of commands) {
      expect(command.title.length).toBeGreaterThan(0);
      expect(command.title).not.toMatch(/^%.*%$/);
    }
  });

  it('keeps Simplified-only glyphs out of the Traditional catalog', async () => {
    // Same oracle as src/webview/strings.test.ts and web-shell's
    // client/test/zh-tw-glyphs.ts: a Han glyph the Simplified CLI pack uses
    // and the Traditional pack never uses is Simplified-only. The exclusions
    // are valid Traditional glyphs the zh-TW pack renders with a different
    // word.
    const HAN = /[㐀-鿿]/;
    const TRADITIONAL_GLYPHS_THE_CLI_PACK_OMITS = new Set([
      '餐',
      '光',
      '抓',
      '身',
    ]);

    async function packCharacters(
      locale: 'zh' | 'zh-TW',
    ): Promise<Set<string>> {
      const url = new URL(
        `../../serve/src/support/i18n/locales/${locale}.js`,
        import.meta.url,
      ).href;
      const { default: pack } = (await import(url)) as {
        default: Record<string, string | string[]>;
      };
      const text = Object.values(pack).flat().join('');
      return new Set([...text].filter((char) => HAN.test(char)));
    }

    const simplified = await packCharacters('zh');
    const traditional = await packCharacters('zh-TW');
    const simplifiedOnly = [...simplified].filter(
      (char) =>
        !traditional.has(char) &&
        !TRADITIONAL_GLYPHS_THE_CLI_PACK_OMITS.has(char),
    );
    const glyphs = new RegExp(`[${simplifiedOnly.join('')}]`);

    expect(
      Object.values(readCatalog('../package.nls.zh-tw.json')).join(''),
    ).not.toMatch(glyphs);
  });

  it('includes the manifest language catalogs in the extension package', async () => {
    const files = await listFiles({
      cwd: resolve(import.meta.dirname, '..'),
      packageManager: PackageManager.None,
    });

    expect(files).toContain('package.nls.json');
    expect(files).toContain('package.nls.zh-cn.json');
    expect(files).toContain('package.nls.zh-tw.json');
  });

  it('keeps the Activity Bar chat entry visible without runtime context', () => {
    const manifest = readManifest();

    const sidebarContainer =
      manifest.contributes.viewsContainers.activitybar.find(
        (item) => item.id === 'qwen-code-sidebar',
      );
    const sidebarView = manifest.contributes.views['qwen-code-sidebar']?.find(
      (item) => item.id === 'qwen-code.chatView.sidebar',
    );

    expect(sidebarContainer?.when).toBeUndefined();
    expect(sidebarView?.when).toBeUndefined();
  });
});

describe('generated settings schema', () => {
  function readSettingsSchema(): {
    properties?: {
      general?: { properties?: Record<string, unknown> };
      ui?: {
        properties?: Record<string, { description?: string }>;
      };
    };
  } {
    return JSON.parse(
      readFileSync(
        resolve(import.meta.dirname, '../schemas/settings.schema.json'),
        'utf8',
      ),
    );
  }

  it('does not advertise the removed dynamic command translation setting', () => {
    const schema = readSettingsSchema();

    expect(schema.properties?.general?.properties).not.toHaveProperty(
      'dynamicCommandTranslation',
    );
  });

  it('describes the two-way tool-details click gesture', () => {
    const schema = readSettingsSchema();

    expect(
      schema.properties?.ui?.properties?.showToolCallDetails?.description,
    ).toContain(
      'click the summary to expand it and the first row of the expanded group to collapse it again',
    );
  });
});
