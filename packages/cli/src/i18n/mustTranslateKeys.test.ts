/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setLanguageAsync, t } from './index.js';
import { SUPPORTED_LANGUAGES } from './languages.js';
import { MUST_TRANSLATE_KEYS } from '@qwen-code/serve/support/i18n/mustTranslateKeys.js';
import type { TranslationDict } from './translationDict.js';
import { BuiltinCommandLoader } from '../services/BuiltinCommandLoader.js';
import { advisorCommand } from '../ui/commands/advisor-command.js';
import { approvalModeCommand } from '../ui/commands/approvalModeCommand.js';
import { arenaCommand } from '../ui/commands/arenaCommand.js';
import { btwCommand } from '../ui/commands/btwCommand.js';
import { extensionsCommand } from '../ui/commands/extensionsCommand.js';
import { languageCommand } from '../ui/commands/languageCommand.js';
import { mcpCommand } from '../ui/commands/mcpCommand.js';
import { memoryCommand } from '../ui/commands/memoryCommand.js';
import { planCommand } from '../ui/commands/planCommand.js';
import { rememberCommand } from '../ui/commands/rememberCommand.js';
import { statuslineCommand } from '../ui/commands/statuslineCommand.js';
import type { SlashCommand } from '../ui/commands/types.js';

const FORK_COMMAND_REQUIRED_KEYS = [
  'Spawn a background agent that inherits the full conversation',
  'Please provide a directive. Usage: /fork <directive>',
  'Cannot fork while a response or tool call is in progress. Wait for it to finish or resolve the pending tool call.',
  'Cannot fork before the first conversation turn.',
  'The agent tool is unavailable; cannot fork.',
  'Failed to launch fork: {{error}}',
  'User launched a background fork via /fork: {{directive}}',
  'Forked into a background agent. It inherits this conversation and runs without blocking — track it in the background tasks panel; it reports back when done.',
] as const;

const PR_COMMAND_REQUIRED_KEYS = [
  'Bind a GitHub pull request to this session',
  'Usage: /pr [number | url | ~number | unbind <number | url> | depends <delivery-url> (<upstream-url> [--if-empty] | clear)]',
  'No PRs bound to this session.',
  'Bound PRs: {{list}}',
  'Invalid PR reference. Usage: /pr [number | url | ~number | unbind <number | url> | depends <delivery-url> (<upstream-url> [--if-empty] | clear)]',
  'Could not resolve PR #{{number}} via gh. Pass the full PR URL instead.',
  'Bound PR #{{number}} to this session: {{url}}',
  'PR #{{number}} is already bound to this session: {{url}}',
  'Failed to bind PR #{{number}}.',
  'Failed to bind PR #{{number}}: {{message}}',
  'Unbound PR #{{number}} from this session: {{url}}',
  'PR #{{number}} is not bound to this session.',
  'PR #{{number}} is bound to a different URL on this session: {{url}}',
  'Failed to unbind PR #{{number}}: {{message}}',
  'Could not read the PR bindings for this session.',
  'GitHub CLI (gh) is unavailable or timed out. Pass the full PR URL to bind without it.',
  'PR dependency set: {{delivery}} → {{upstream}}',
  'PR dependency cleared: {{delivery}}',
  'PR dependencies are supported only for GitHub HTTPS pull request URLs.',
  'A PR cannot depend on itself.',
  'Cannot set a dependency on a review or verify PR.',
  'Multiple bindings match PR #{{number}}; cannot choose a dependency target.',
  'Failed to update PR dependency: {{message}}',
  'Failed to update PR dependency.',
  'PR dependency conflict. Refresh with /pr before retrying.',
] as const;

const MEMORY_SHOW_COMMAND_REQUIRED_KEYS = [
  'Print the combined memory content the session carries.',
  'Usage: /memory show, /memory migrate-team or /memory migrate-worktree <path>',
  'Hierarchical memory (QWEN.md or other context files) is loaded but content is empty.',
  'No hierarchical memory (QWEN.md or other context files) is currently loaded.',
  'Loaded memory from {{count}} context file(s).\n\nCurrent combined memory content:\n```markdown\n{{content}}\n```',
  'Current combined memory content:\n```markdown\n{{content}}\n```',
] as const;

const NON_ENGLISH_LANGUAGES = SUPPORTED_LANGUAGES.filter(
  (language) => language.code !== 'en',
);
const STRICT_PARITY_NON_ENGLISH_LANGUAGES = NON_ENGLISH_LANGUAGES.filter(
  (language) => language.strictParity,
);

async function loadEnglishBaselineTranslations(): Promise<TranslationDict> {
  const localePath = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../../serve/src/support/i18n/locales',
    'en.js',
  );
  const module = (await import(pathToFileURL(localePath).href)) as {
    default?: TranslationDict;
  };

  return module.default ?? {};
}

function flattenCommandDescriptions(
  commands: SlashCommand[],
  prefix = '',
): Array<{ path: string; description: string }> {
  const flattened: Array<{ path: string; description: string }> = [];

  for (const command of commands) {
    const commandPath = prefix ? `${prefix} ${command.name}` : command.name;
    flattened.push({
      path: commandPath,
      description: command.description ?? '',
    });

    if (command.subCommands) {
      flattened.push(
        ...flattenCommandDescriptions(command.subCommands, commandPath),
      );
    }
  }

  return flattened;
}

// Switching locales and loading built-in commands triggers dynamic locale
// imports plus full command-tree construction, which is slow on cold Windows
// CI runners — the default 5s per-test budget intermittently times out there.
// Sibling i18n suites (index.test.ts) already use this same generous timeout.
const SLOW_LOCALE_TEST_TIMEOUT_MS = 20000;

describe('must-translate locale coverage', () => {
  afterEach(async () => {
    await setLanguageAsync('en');
  });

  it('includes every required key in the English baseline locale', async () => {
    const enTranslations = await loadEnglishBaselineTranslations();
    const missingKeys = MUST_TRANSLATE_KEYS.filter(
      (key) => !(key in enTranslations),
    );

    expect(missingKeys).toEqual([]);
  });

  it('covers every English locale key in ru', async () => {
    const enTranslations = await loadEnglishBaselineTranslations();
    const localePath = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../../serve/src/support/i18n/locales',
      'ru.js',
    );
    const ruTranslations =
      (
        (await import(pathToFileURL(localePath).href)) as {
          default?: TranslationDict;
        }
      ).default ?? {};
    const missingKeys = Object.keys(enTranslations).filter(
      (key) => !(key in ruTranslations),
    );

    expect(missingKeys).toEqual([]);
    expect(ruTranslations['Copied to clipboard']).toBe(
      'Скопировано в буфер обмена',
    );
    const terminologyOffenders = Object.entries(ruTranslations).filter(
      ([, value]) => {
        const text =
          typeof value === 'function'
            ? value({})
            : Array.isArray(value)
              ? value.join('\n')
              : value;
        return /таймаут/i.test(text) || /мост[а-яё]*\s+зрен/i.test(text);
      },
    );
    expect(terminologyOffenders).toEqual([]);
    await setLanguageAsync('ru');
    expect(t('{{count}} extensions', { count: '5' })).toBe('5 расширений');
  });

  it('requires translation coverage for /fork user-facing strings', () => {
    expect(MUST_TRANSLATE_KEYS).toEqual(
      expect.arrayContaining([...FORK_COMMAND_REQUIRED_KEYS]),
    );
  });

  it('requires translation coverage for /pr user-facing strings', () => {
    expect(MUST_TRANSLATE_KEYS).toEqual(
      expect.arrayContaining([...PR_COMMAND_REQUIRED_KEYS]),
    );
  });

  it('requires translation coverage for /memory show user-facing strings', () => {
    expect(MUST_TRANSLATE_KEYS).toEqual(
      expect.arrayContaining([...MEMORY_SHOW_COMMAND_REQUIRED_KEYS]),
    );
  });

  it.each(NON_ENGLISH_LANGUAGES)(
    'does not fall back to English for required keys in %s',
    async (language) => {
      await setLanguageAsync(language.code);

      const untranslated = MUST_TRANSLATE_KEYS.filter((key) => t(key) === key);

      expect(untranslated).toEqual([]);
    },
    SLOW_LOCALE_TEST_TIMEOUT_MS,
  );

  it.each(NON_ENGLISH_LANGUAGES)(
    'translates built-in command descriptions in %s',
    async (language) => {
      await setLanguageAsync(language.code);

      const extensionSubcommands = new Map(
        (extensionsCommand.subCommands ?? []).map((command) => [
          command.name,
          command.description,
        ]),
      );

      expect(languageCommand.description).not.toBe(
        'View or change the language setting',
      );
      expect(mcpCommand.description).not.toBe('Open MCP management dialog');
      expect(planCommand.description).not.toBe(
        'Switch to plan mode or exit plan mode',
      );
      expect(approvalModeCommand.description).not.toBe(
        'View or change the approval mode for tool usage',
      );
      expect(arenaCommand.description).not.toBe('Manage Arena sessions');
      expect(advisorCommand.description).not.toBe(
        'Get a second opinion on the current conversation from a reviewer model',
      );
      expect(btwCommand.description).not.toBe(
        'Ask a quick side question without affecting the main conversation',
      );
      expect(extensionsCommand.description).not.toBe('Manage extensions');
      expect(extensionSubcommands.get('manage')).not.toBe(
        'Manage installed extensions',
      );
      expect(extensionSubcommands.get('install')).not.toBe(
        'Install an extension from a git repo or local path',
      );
      expect(extensionSubcommands.get('explore')).not.toBe(
        'Open extensions page in your browser',
      );
      expect(memoryCommand.description).not.toBe('Open the memory manager.');
      const memoryShow = memoryCommand.subCommands?.find(
        (command) => command.name === 'show',
      );
      expect(memoryShow?.description).not.toBe(
        'Print the combined memory content the session carries.',
      );
      expect(rememberCommand.description).not.toBe(
        'Save a durable memory to the memory system.',
      );
      expect(statuslineCommand.description).not.toBe(
        "Set up Qwen Code's status line UI",
      );
    },
    SLOW_LOCALE_TEST_TIMEOUT_MS,
  );

  it.each(STRICT_PARITY_NON_ENGLISH_LANGUAGES)(
    'does not fall back to English for any built-in command description in strict-parity locale %s',
    async (language) => {
      const loader = new BuiltinCommandLoader(null);

      await setLanguageAsync('en');
      const englishDescriptions = new Map(
        flattenCommandDescriptions(
          await loader.loadCommands(new AbortController().signal),
        ).map(({ path, description }) => [path, description]),
      );

      await setLanguageAsync(language.code);
      const fallbackDescriptions = flattenCommandDescriptions(
        await loader.loadCommands(new AbortController().signal),
      )
        .filter(
          ({ path, description }) =>
            englishDescriptions.get(path) === description,
        )
        .map(({ path }) => path);

      expect(fallbackDescriptions).toEqual([]);
    },
    SLOW_LOCALE_TEST_TIMEOUT_MS,
  );

  it.each(NON_ENGLISH_LANGUAGES)(
    'translates all AskUserQuestion recommended and shortcut hint keys in %s',
    async (language) => {
      const askUserKeys = [
        '(Recommended)',
        '↑/↓: Navigate | ←/→: Switch tabs | Enter: Select',
        '↑/↓: Navigate | ←/→: Switch tabs | Space: Toggle | Enter: Confirm | Esc: Cancel',
        '↑/↓: Navigate | ←/→: Switch tabs | Enter: Select | Esc: Cancel',
        '↑/↓: Navigate | Space: Toggle | Enter: Confirm | Esc: Cancel',
        '↑/↓: Navigate | Enter: Select | Esc: Cancel',
      ] as const;

      await setLanguageAsync(language.code);
      for (const key of askUserKeys) {
        expect(t(key)).not.toBe(key);
      }
    },
    SLOW_LOCALE_TEST_TIMEOUT_MS,
  );
});
