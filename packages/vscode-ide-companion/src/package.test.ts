/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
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
    const required = placeholders(readManifest());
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
