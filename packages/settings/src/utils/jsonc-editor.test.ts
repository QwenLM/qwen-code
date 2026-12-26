/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import {
  updateSettingsFilePreservingFormat,
  applyUpdates,
  parseJsoncObject,
  updateJsoncContent,
} from './jsonc-editor.js';

describe('jsonc editor', () => {
  let tempDir: string;
  let testFilePath: string;

  beforeEach(() => {
    // Create a temporary directory for test files
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'preserve-format-test-'));
    testFilePath = path.join(tempDir, 'settings.json');
  });

  afterEach(() => {
    // Clean up temporary directory
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  describe('updateSettingsFilePreservingFormat', () => {
    it('should preserve comments when updating settings', () => {
      const originalContent = `{
        // Model configuration
        "model": "gemini-2.5-pro",
        "ui": {
          // Theme setting
          "theme": "dark"
        }
      }`;

      fs.writeFileSync(testFilePath, originalContent, 'utf-8');

      updateSettingsFilePreservingFormat(testFilePath, {
        model: 'gemini-2.5-flash',
      });

      const updatedContent = fs.readFileSync(testFilePath, 'utf-8');

      expect(updatedContent).toContain('// Model configuration');
      expect(updatedContent).toContain('// Theme setting');
      expect(updatedContent).toContain('"model": "gemini-2.5-flash"');
      expect(updatedContent).toContain('"theme": "dark"');
    });

    it('should handle nested object updates', () => {
      const originalContent = `{
        "ui": {
          "theme": "dark",
          "showLineNumbers": true
        }
      }`;

      fs.writeFileSync(testFilePath, originalContent, 'utf-8');

      updateSettingsFilePreservingFormat(testFilePath, {
        ui: {
          theme: 'light',
          showLineNumbers: true,
        },
      });

      const updatedContent = fs.readFileSync(testFilePath, 'utf-8');
      expect(updatedContent).toContain('"theme": "light"');
      expect(updatedContent).toContain('"showLineNumbers": true');
    });

    it('should add new fields while preserving existing structure', () => {
      const originalContent = `{
        // Existing config
        "model": "gemini-2.5-pro"
      }`;

      fs.writeFileSync(testFilePath, originalContent, 'utf-8');

      updateSettingsFilePreservingFormat(testFilePath, {
        model: 'gemini-2.5-pro',
        newField: 'newValue',
      });

      const updatedContent = fs.readFileSync(testFilePath, 'utf-8');
      expect(updatedContent).toContain('// Existing config');
      expect(updatedContent).toContain('"newField": "newValue"');
    });

    it('should create file if it does not exist', () => {
      updateSettingsFilePreservingFormat(testFilePath, {
        model: 'gemini-2.5-pro',
      });

      expect(fs.existsSync(testFilePath)).toBe(true);
      const content = fs.readFileSync(testFilePath, 'utf-8');
      expect(content).toContain('"model": "gemini-2.5-pro"');
    });

    it('should handle complex real-world scenario', () => {
      const complexContent = `{
        // Settings
        "model": "gemini-2.5-pro",
        "mcpServers": {
          // Active server
          "context7": {
            "headers": {
              "API_KEY": "test-key" // API key
            }
          }
        }
      }`;

      fs.writeFileSync(testFilePath, complexContent, 'utf-8');

      updateSettingsFilePreservingFormat(testFilePath, {
        model: 'gemini-2.5-flash',
        mcpServers: {
          context7: {
            headers: {
              API_KEY: 'new-test-key',
            },
          },
        },
        newSection: {
          setting: 'value',
        },
      });

      const updatedContent = fs.readFileSync(testFilePath, 'utf-8');

      // Verify comments preserved
      expect(updatedContent).toContain('// Settings');
      expect(updatedContent).toContain('// Active server');
      expect(updatedContent).toContain('// API key');

      // Verify updates applied
      expect(updatedContent).toContain('"model": "gemini-2.5-flash"');
      expect(updatedContent).toContain('"newSection"');
      expect(updatedContent).toContain('"API_KEY": "new-test-key"');
    });

    it('should handle corrupted JSON files gracefully', () => {
      const corruptedContent = `{
        "model": "gemini-2.5-pro",
        "ui": {
          "theme": "dark"
        // Missing closing brace
      `;

      fs.writeFileSync(testFilePath, corruptedContent, 'utf-8');

      expect(() => {
        updateSettingsFilePreservingFormat(testFilePath, {
          model: 'gemini-2.5-flash',
        });
      }).not.toThrow();

      const unchangedContent = fs.readFileSync(testFilePath, 'utf-8');
      expect(unchangedContent).toBe(corruptedContent);
    });
  });
});

describe('updateJsoncContent', () => {
  it('removes a deleted property with its trailing inline comment', () => {
    const original = `{
  "keep": true,
  "remove": false // belongs to remove
}`;

    const updated = updateJsoncContent(original, { keep: true }, true);

    expect(updated).toContain('"keep": true');
    expect(updated).not.toContain('"remove"');
    expect(updated).not.toContain('belongs to remove');
    expect(updated.endsWith('\n')).toBe(false);
  });

  it('preserves CRLF, tab indentation, final newline, and a UTF-8 BOM', () => {
    const original =
      '\uFEFF{\r\n\t// Existing setting\r\n\t"model": "qwen"\r\n}\r\n';

    const updated = updateJsoncContent(original, {
      model: 'qwen',
      approvalMode: 'default',
    });

    expect(updated.startsWith('\uFEFF')).toBe(true);
    expect(updated).toContain('// Existing setting');
    expect(updated).toContain('\r\n\t"approvalMode": "default"\r\n');
    expect(updated.endsWith('\r\n')).toBe(true);
  });

  it('detects indentation from properties rather than quoted comments', () => {
    const original = `{
  /*
    "example": true
  */
\t"model": "qwen"
}`;

    const updated = updateJsoncContent(original, {
      model: 'qwen-3',
      approvalMode: 'default',
    });

    expect(updated).toContain('\n\t"model": "qwen-3"');
    expect(updated).toContain('\n\t"approvalMode": "default"');
  });

  it('normalizes duplicate keys before applying an effective update', () => {
    const original = `{
  // ignored duplicate
  "model": "first", // ignored inline comment
  // effective duplicate
  "model": "second",
  "nested": {
    "value": 1,
    "value": 2
  }
}`;

    const updated = updateJsoncContent(original, {
      model: 'updated',
      nested: { value: 3 },
    });

    expect(parseJsoncObject(updated)).toEqual({
      model: 'updated',
      nested: { value: 3 },
    });
    expect(updated.match(/"model"/g)).toHaveLength(1);
    expect(updated.match(/"value"/g)).toHaveLength(1);
    expect(updated).not.toContain('ignored duplicate');
    expect(updated).not.toContain('ignored inline comment');
  });

  it('leaves a semantic no-op byte-for-byte unchanged', () => {
    const original = `{
  // untouched
  "model": "qwen",
}`;

    expect(updateJsoncContent(original, { model: 'qwen' })).toBe(original);
  });

  it('does not rewrite unchanged arrays containing objects', () => {
    const original = `{
  "items": [
    // Preserve the original object text.
    { "value": 1, "value": 2 },
  ],
  "model": "qwen"
}`;

    const updated = updateJsoncContent(original, { model: 'qwen-3' });

    expect(updated).toContain('// Preserve the original object text.');
    expect(updated.match(/"value"/g)).toHaveLength(2);
  });

  it('removes keys that collide with Object prototype names in sync mode', () => {
    const original = `{
  "toString": "remove",
  "keep": true
}`;

    const updated = updateJsoncContent(original, { keep: true }, true);

    expect(parseJsoncObject(updated)).toEqual({ keep: true });
    expect(updated).not.toContain('"toString"');
  });

  it('parses prototype-named properties without changing object prototypes', () => {
    const parsed = parseJsoncObject(`{
  "__proto__": { "polluted": true },
  "constructor": "value",
  "prototype": "value"
}`);

    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
    expect(Object.hasOwn(parsed, '__proto__')).toBe(true);
    expect(parsed['__proto__']).toEqual({ polluted: true });
    expect(Object.prototype).not.toHaveProperty('polluted');
  });

  it.each(['{ "model": "qwen"', '[]', '"hello"', '42', 'true', 'null'])(
    'rejects malformed or non-object JSONC: %s',
    (content) => {
      expect(() => updateJsoncContent(content, { model: 'qwen' })).toThrow();
    },
  );
});

describe('applyUpdates', () => {
  it('should apply updates correctly', () => {
    const original = { a: 1, b: { c: 2 } };
    const updates = { b: { c: 3 } };
    const result = applyUpdates(original, updates);
    expect(result).toEqual({ a: 1, b: { c: 3 } });
  });
  it('should apply updates correctly when empty', () => {
    const original = { a: 1, b: { c: 2 } };
    const updates = { b: {} };
    const result = applyUpdates(original, updates);
    expect(result).toEqual({ a: 1, b: {} });
  });

  it('should remove own keys that collide with Object prototype names', () => {
    const original = { toString: 'remove', keep: true };

    expect(applyUpdates(original, { keep: true }, true)).toEqual({
      keep: true,
    });
  });

  it('should replace the object at the exact replace path', () => {
    const original = {
      ui: { theme: 'dark' },
      mcpServers: {
        keep: { command: 'node' },
        remove: { command: 'python' },
      },
    };
    const updates = {
      mcpServers: {
        keep: { command: 'node' },
      },
    };

    const result = applyUpdates(original, updates, false, ['mcpServers']);

    expect(result).toEqual({
      ui: { theme: 'dark' },
      mcpServers: {
        keep: { command: 'node' },
      },
    });
  });

  it('should replace a nested object while preserving siblings', () => {
    const original = {
      ui: {
        theme: { color: 'red', mode: 'dark' },
        fontSize: 14,
      },
    };
    const updates = {
      ui: {
        theme: { color: 'blue' },
      },
    };

    const result = applyUpdates(original, updates, false, ['ui', 'theme']);

    expect(result).toEqual({
      ui: {
        theme: { color: 'blue' },
        fontSize: 14,
      },
    });
  });

  it('should replace multiple whole records in one update', () => {
    const original = {
      model: { name: 'keep', preferences: { old: { contextWindow: 1 } } },
      agents: {
        maxParallelAgentsByModel: { old: 2, stale: 3 },
        builtin: { exploreModel: 'x' },
      },
      modelPricing: { old: { input: 1 }, stale: { input: 2 } },
      hooks: { PreToolUse: [{ hooks: [{ type: 'prompt', model: 'old' }] }] },
    };
    const updates = {
      model: { preferences: { next: { contextWindow: 1 } } },
      agents: { maxParallelAgentsByModel: { next: 2 } },
      modelPricing: { next: { input: 1 } },
      hooks: { PreToolUse: [{ hooks: [{ type: 'prompt', model: 'next' }] }] },
    };

    const result = applyUpdates(original, updates, false, [
      ['model', 'preferences'],
      ['agents', 'maxParallelAgentsByModel'],
      ['modelPricing'],
      ['hooks'],
    ]);

    expect(result).toEqual({
      model: { name: 'keep', preferences: { next: { contextWindow: 1 } } },
      agents: {
        maxParallelAgentsByModel: { next: 2 },
        builtin: { exploreModel: 'x' },
      },
      modelPricing: { next: { input: 1 } },
      hooks: { PreToolUse: [{ hooks: [{ type: 'prompt', model: 'next' }] }] },
    });

    expect(
      applyUpdates(
        { modelPricing: { old: { input: 1 } } },
        { modelPricing: {} },
        false,
        [['modelPricing']],
      ),
    ).toEqual({ modelPricing: {} });
  });

  it('should ignore prototype-pollution keys in updates', () => {
    const original = {};
    const updates = JSON.parse(
      '{"safe":true,"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"nested":{"prototype":{"polluted":true},"keep":1}}',
    ) as Record<string, unknown>;

    const result = applyUpdates(original, updates);

    expect(result).toEqual({
      safe: true,
      nested: {
        keep: 1,
      },
    });
    expect(Object.prototype).not.toHaveProperty('polluted');
  });
});

describe('migration write-back via updateSettingsFilePreservingFormat', () => {
  let tempDir: string;
  let testFilePath: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'migration-writeback-test-'),
    );
    testFilePath = path.join(tempDir, 'settings.json');
  });

  afterEach(() => {
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('should preserve comments on keys that exist in both original and updates', () => {
    const original = `{
  // My model choice
  "model": "gemini-2.5-pro",
  "ui": {
    // Theme preference
    "theme": "dark"
  }
}`;

    fs.writeFileSync(testFilePath, original, 'utf-8');

    // Runtime update: only changes model, keeps ui
    const updates = {
      model: 'gemini-2.5-flash',
      ui: {
        theme: 'dark',
      },
    };

    updateSettingsFilePreservingFormat(testFilePath, updates);

    const result = fs.readFileSync(testFilePath, 'utf-8');

    // Comments on preserved keys survive
    expect(result).toContain('// My model choice');
    expect(result).toContain('// Theme preference');
    // Updated value applied
    expect(result).toContain('"model": "gemini-2.5-flash"');
  });

  it('should add new keys while preserving existing comments', () => {
    const original = `{
  // API configuration
  "model": "gemini-2.5-flash"
}`;

    fs.writeFileSync(testFilePath, original, 'utf-8');

    const updates = {
      model: 'gemini-2.5-flash',
      $version: 3,
    };

    updateSettingsFilePreservingFormat(testFilePath, updates);

    const result = fs.readFileSync(testFilePath, 'utf-8');

    // Original comment preserved
    expect(result).toContain('// API configuration');
    // New key added
    expect(result).toContain('$version');
  });

  it('should preserve inline comments and trailing commas', () => {
    const original = `{
  "model": "gemini-2.5-pro", // inline comment
  "ui": {
    "theme": "dark",
  },
}`;

    fs.writeFileSync(testFilePath, original, 'utf-8');

    const updates = {
      model: 'gemini-2.5-flash',
      ui: {
        theme: 'light',
      },
    };

    updateSettingsFilePreservingFormat(testFilePath, updates);

    const result = fs.readFileSync(testFilePath, 'utf-8');

    // Inline comment preserved
    expect(result).toContain('// inline comment');
    // Values updated
    expect(result).toContain('"model": "gemini-2.5-flash"');
    expect(result).toContain('"theme": "light",');
    expect(result.trimEnd().endsWith(',\n}')).toBe(true);
  });

  it('should remove nested zombie keys in sync mode', () => {
    // Simulate a V2 settings file with deprecated disable* keys inside nested objects
    const v2Settings = `{
  "general": {
    // Auto-update setting
    "disableAutoUpdate": true,
    "disableUpdateNag": true
  },
  "ui": {
    "theme": "dark"
  },
  "$version": 2
}`;

    fs.writeFileSync(testFilePath, v2Settings, 'utf-8');

    // Migrated V3 settings: disable* keys removed, enable* keys added
    const migratedSettings = {
      general: {
        enableAutoUpdate: false,
      },
      ui: {
        theme: 'dark',
      },
      $version: 3,
    };

    const result = updateSettingsFilePreservingFormat(
      testFilePath,
      migratedSettings,
      true,
    );

    expect(result).toBe(true);
    const content = fs.readFileSync(testFilePath, 'utf-8');

    // Deprecated nested keys must be removed
    expect(content).not.toContain('disableAutoUpdate');
    expect(content).not.toContain('disableUpdateNag');
    // New keys must be present
    expect(content).toContain('enableAutoUpdate');
    expect(content).toContain('$version');
    // Unrelated keys preserved
    expect(content).toContain('"theme": "dark"');
  });

  it('should remove top-level zombie keys in sync mode', () => {
    const original = `{
  "theme": "dark",
  "model": "gemini-2.5-pro",
  "deprecatedKey": "zombie"
}`;

    fs.writeFileSync(testFilePath, original, 'utf-8');

    const migratedSettings = {
      model: 'gemini-2.5-flash',
      $version: 3,
    };

    const result = updateSettingsFilePreservingFormat(
      testFilePath,
      migratedSettings,
      true,
    );

    expect(result).toBe(true);
    const content = fs.readFileSync(testFilePath, 'utf-8');

    // Top-level zombie removed
    expect(content).not.toContain('theme');
    expect(content).not.toContain('deprecatedKey');
    // Migrated keys present
    expect(content).toContain('"model": "gemini-2.5-flash"');
    expect(content).toContain('$version');
  });

  it('should preserve unrelated keys in nested objects during sync', () => {
    // The migrated object represents the full desired state — migrations
    // preserve unrelated keys, so they appear in the migrated output.
    const original = `{
  "general": {
    "disableAutoUpdate": true,
    "someOtherSetting": "keep-me"
  }
}`;

    fs.writeFileSync(testFilePath, original, 'utf-8');

    // After migration: disableAutoUpdate removed, enableAutoUpdate added,
    // someOtherSetting preserved (migrations carry forward unrelated keys)
    const migratedSettings = {
      general: {
        enableAutoUpdate: false,
        someOtherSetting: 'keep-me',
      },
    };

    const result = updateSettingsFilePreservingFormat(
      testFilePath,
      migratedSettings,
      true,
    );

    expect(result).toBe(true);
    const content = fs.readFileSync(testFilePath, 'utf-8');

    // Deprecated key removed
    expect(content).not.toContain('disableAutoUpdate');
    // New key added
    expect(content).toContain('enableAutoUpdate');
    // Unrelated key in same nested object preserved
    expect(content).toContain('someOtherSetting');
    expect(content).toContain('keep-me');
  });

  it('should remove all keys when sync=true with empty updates object', () => {
    // Documents the behavior: sync mode with empty updates wipes all keys.
    // This is intentional for migrations that restructure the entire file.
    const original = `{
  "a": 1,
  "b": { "c": 2 }
}`;
    fs.writeFileSync(testFilePath, original, 'utf-8');

    const result = updateSettingsFilePreservingFormat(testFilePath, {}, true);

    expect(result).toBe(true);
    const content = fs.readFileSync(testFilePath, 'utf-8');
    expect(content).not.toContain('"a"');
    expect(content).not.toContain('"b"');
    expect(content).not.toContain('"c"');
  });

  it('prunes empty parent objects when unsetting nested keys while keeping siblings', () => {
    const original = `{
  "serve": {
    "maxSessions": 10
  },
  "general": {
    "checkpointing": {
      "enabled": true
    }
  },
  "ui": {
    "theme": "dark",
    "hideTips": true
  }
}`;
    fs.writeFileSync(testFilePath, original, 'utf-8');

    expect(
      updateSettingsFilePreservingFormat(testFilePath, {
        serve: { maxSessions: undefined },
      }),
    ).toBe(true);
    expect(JSON.parse(fs.readFileSync(testFilePath, 'utf-8'))).toEqual({
      general: { checkpointing: { enabled: true } },
      ui: { theme: 'dark', hideTips: true },
    });

    expect(
      updateSettingsFilePreservingFormat(testFilePath, {
        general: { checkpointing: { enabled: undefined } },
      }),
    ).toBe(true);
    expect(JSON.parse(fs.readFileSync(testFilePath, 'utf-8'))).toEqual({
      ui: { theme: 'dark', hideTips: true },
    });

    expect(
      updateSettingsFilePreservingFormat(testFilePath, {
        ui: { hideTips: undefined },
      }),
    ).toBe(true);
    expect(JSON.parse(fs.readFileSync(testFilePath, 'utf-8'))).toEqual({
      ui: { theme: 'dark' },
    });
  });

  it('preserves explicit empty objects and skips absent or nonexistent pure-deletion updates', () => {
    const missingFile = path.join(tempDir, 'nonexistent-settings.json');
    expect(
      updateSettingsFilePreservingFormat(missingFile, {
        serve: { maxSessions: undefined },
      }),
    ).toBe(true);
    expect(fs.existsSync(missingFile)).toBe(false);

    fs.writeFileSync(
      testFilePath,
      '{\n  "ui": {\n    "theme": "dark"\n  }\n}',
      'utf-8',
    );
    expect(
      updateSettingsFilePreservingFormat(testFilePath, {
        serve: { maxSessions: undefined },
      }),
    ).toBe(true);
    expect(JSON.parse(fs.readFileSync(testFilePath, 'utf-8'))).toEqual({
      ui: { theme: 'dark' },
    });

    expect(
      updateSettingsFilePreservingFormat(testFilePath, {
        mcpServers: {},
      }),
    ).toBe(true);
    expect(JSON.parse(fs.readFileSync(testFilePath, 'utf-8'))).toEqual({
      ui: { theme: 'dark' },
      mcpServers: {},
    });

    // A no-op delete of an absent child under an explicit empty object leaves
    // the explicit empty object untouched and avoids rewriting the file.
    fs.writeFileSync(
      testFilePath,
      '{\n  "ui": {},\n  "general": {\n    "checkpointing": {}\n  }\n}',
      'utf-8',
    );
    const statBefore = fs.statSync(testFilePath);
    expect(
      updateSettingsFilePreservingFormat(testFilePath, {
        ui: { theme: undefined },
      }),
    ).toBe(true);
    expect(
      updateSettingsFilePreservingFormat(testFilePath, {
        general: { checkpointing: { enabled: undefined } },
      }),
    ).toBe(true);
    expect(JSON.parse(fs.readFileSync(testFilePath, 'utf-8'))).toEqual({
      ui: {},
      general: { checkpointing: {} },
    });
    expect(fs.statSync(testFilePath).mtimeMs).toBe(statBefore.mtimeMs);
  });
});
