/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDisplayValue } from './settings-display-value.js';
import {
  TEST_ONLY,
  getEffectiveValue,
  setPendingSettingValue,
  settingExistsInScope,
} from '../../config/settingsUtils.js';
import {
  getSettingsSchema,
  type SettingDefinition,
  type Settings,
  type SettingsSchema,
  type SettingsSchemaType,
} from '@qwen-code/settings/config/settingsSchema.js';

vi.mock(
  '@qwen-code/settings/config/settingsSchema.js',
  async (importOriginal) => {
    const original =
      await importOriginal<
        typeof import('@qwen-code/settings/config/settingsSchema.js')
      >();
    return {
      ...original,
      getSettingsSchema: vi.fn(),
    };
  },
);

function makeMockSettings(settings: unknown): Settings {
  return settings as Settings;
}

describe('getDisplayValue', () => {
  beforeEach(() => {
    const SETTINGS_SCHEMA = {
      ui: {
        type: 'object',
        label: 'UI',
        category: 'UI',
        requiresRestart: false,
        default: {},
        description: 'User interface settings.',
        showInDialog: false,
        properties: {
          requiresRestart: {
            type: 'boolean',
            label: 'Requires Restart',
            category: 'UI',
            default: false,
            requiresRestart: true,
            showInDialog: true,
          },
        },
      },
    } as const satisfies SettingsSchema;

    vi.mocked(getSettingsSchema).mockReturnValue(
      SETTINGS_SCHEMA as unknown as SettingsSchemaType,
    );
  });
  afterEach(() => {
    TEST_ONLY.clearFlattenedSchema();
    vi.clearAllMocks();
    vi.resetAllMocks();
  });

  it('should handle nested settings display correctly', () => {
    vi.mocked(getSettingsSchema).mockReturnValue({
      context: {
        type: 'object',
        label: 'Context',
        category: 'Context',
        requiresRestart: false,
        default: {},
        description: 'Settings for managing context provided to the model.',
        showInDialog: false,
        properties: {
          fileFiltering: {
            type: 'object',
            label: 'File Filtering',
            category: 'Context',
            requiresRestart: true,
            default: {},
            description: 'Settings for git-aware file filtering.',
            showInDialog: false,
            properties: {
              respectGitIgnore: {
                type: 'boolean',
                label: 'Respect .gitignore',
                category: 'Context',
                requiresRestart: true,
                default: true,
                description: 'Respect .gitignore files when searching',
                showInDialog: true,
              },
            },
          },
        },
      },
    } as unknown as SettingsSchemaType);

    // Test the specific issue with fileFiltering.respectGitIgnore
    const key = 'context.fileFiltering.respectGitIgnore';
    const initialSettings = makeMockSettings({});
    const pendingSettings = makeMockSettings({});

    // Set the nested setting to true
    const updatedPendingSettings = setPendingSettingValue(
      key,
      true,
      pendingSettings,
    );

    // Check if the setting exists in pending settings
    const existsInPending = settingExistsInScope(key, updatedPendingSettings);
    expect(existsInPending).toBe(true);

    // Get the value from pending settings
    const valueFromPending = getEffectiveValue(key, updatedPendingSettings, {});
    expect(valueFromPending).toBe(true);

    // Test getDisplayValue should show the pending change
    const displayValue = getDisplayValue(
      key,
      initialSettings,
      {},
      new Set(),
      updatedPendingSettings,
    );
    expect(displayValue).toBe('true'); // Should show true (no * since value matches default)

    // Test that modified settings also show the * indicator
    const modifiedSettings = new Set([key]);
    const displayValueWithModified = getDisplayValue(
      key,
      initialSettings,
      {},
      modifiedSettings,
      {},
    );
    expect(displayValueWithModified).toBe('true*'); // Should show true* because it's in modified settings and default is true
  });

  it('renders an unset tri-state boolean without exposing undefined', () => {
    vi.mocked(getSettingsSchema).mockReturnValue({
      tools: {
        type: 'object',
        label: 'Tools',
        category: 'Tools',
        requiresRestart: true,
        default: {},
        description: 'Tools',
        showInDialog: false,
        properties: {
          webSearch: {
            type: 'object',
            label: 'Web Search',
            category: 'Tools',
            requiresRestart: true,
            default: {},
            description: 'Web Search',
            showInDialog: false,
            properties: {
              enabled: {
                type: 'boolean',
                label: 'Enable WebSearch',
                category: 'Tools',
                requiresRestart: true,
                default: undefined,
                description: 'Enable WebSearch',
                showInDialog: true,
              },
            },
          },
        },
      },
    } as unknown as SettingsSchemaType);

    expect(
      getDisplayValue(
        'tools.webSearch.enabled',
        makeMockSettings({}),
        makeMockSettings({}),
        new Set(),
      ),
    ).toBe('(not set)');
  });

  it('renders a pending reset to an unset tri-state value', () => {
    vi.mocked(getSettingsSchema).mockReturnValue({
      tools: {
        type: 'object',
        label: 'Tools',
        category: 'Tools',
        requiresRestart: true,
        default: {},
        description: 'Tools',
        showInDialog: false,
        properties: {
          webSearch: {
            type: 'object',
            label: 'Web Search',
            category: 'Tools',
            requiresRestart: true,
            default: {},
            description: 'Web Search',
            showInDialog: false,
            properties: {
              enabled: {
                type: 'boolean',
                label: 'Enable WebSearch',
                category: 'Tools',
                requiresRestart: true,
                default: undefined,
                description: 'Enable WebSearch',
                showInDialog: true,
              },
            },
          },
        },
      },
    } as unknown as SettingsSchemaType);

    expect(
      getDisplayValue(
        'tools.webSearch.enabled',
        makeMockSettings({ tools: { webSearch: { enabled: true } } }),
        makeMockSettings({ tools: { webSearch: { enabled: true } } }),
        new Set(['tools.webSearch.enabled']),
        makeMockSettings({ tools: { webSearch: { enabled: undefined } } }),
      ),
    ).toBe('(not set)*');
  });

  describe('enum behavior', () => {
    enum StringEnum {
      FOO = 'foo',
      BAR = 'bar',
      BAZ = 'baz',
    }

    enum NumberEnum {
      ONE = 1,
      TWO = 2,
      THREE = 3,
    }

    const SETTING: SettingDefinition = {
      type: 'enum',
      label: 'Theme',
      options: [
        {
          value: StringEnum.FOO,
          label: 'Foo',
        },
        {
          value: StringEnum.BAR,
          label: 'Bar',
        },
        {
          value: StringEnum.BAZ,
          label: 'Baz',
        },
      ],
      category: 'UI',
      requiresRestart: false,
      default: StringEnum.BAR,
      description: 'The color theme for the UI.',
      showInDialog: false,
    };

    it('handles display of number-based enums', () => {
      vi.mocked(getSettingsSchema).mockReturnValue({
        ui: {
          properties: {
            theme: {
              ...SETTING,
              options: [
                {
                  value: NumberEnum.ONE,
                  label: 'One',
                },
                {
                  value: NumberEnum.TWO,
                  label: 'Two',
                },
                {
                  value: NumberEnum.THREE,
                  label: 'Three',
                },
              ],
            },
          },
        },
      } as unknown as SettingsSchemaType);

      const settings = makeMockSettings({
        ui: { theme: NumberEnum.THREE },
      });
      const mergedSettings = makeMockSettings({
        ui: { theme: NumberEnum.THREE },
      });
      const modifiedSettings = new Set<string>();

      const result = getDisplayValue(
        'ui.theme',
        settings,
        mergedSettings,
        modifiedSettings,
      );

      expect(result).toBe('Three*');
    });

    it('handles default values for number-based enums', () => {
      vi.mocked(getSettingsSchema).mockReturnValue({
        ui: {
          properties: {
            theme: {
              ...SETTING,
              default: NumberEnum.THREE,
              options: [
                {
                  value: NumberEnum.ONE,
                  label: 'One',
                },
                {
                  value: NumberEnum.TWO,
                  label: 'Two',
                },
                {
                  value: NumberEnum.THREE,
                  label: 'Three',
                },
              ],
            },
          },
        },
      } as unknown as SettingsSchemaType);
      const modifiedSettings = new Set<string>();

      const result = getDisplayValue(
        'ui.theme',
        makeMockSettings({}),
        makeMockSettings({}),
        modifiedSettings,
      );
      expect(result).toBe('Three');
    });

    it('shows the enum display value', () => {
      vi.mocked(getSettingsSchema).mockReturnValue({
        ui: { properties: { theme: { ...SETTING } } },
      } as unknown as SettingsSchemaType);
      const settings = makeMockSettings({ ui: { theme: StringEnum.BAR } });
      const mergedSettings = makeMockSettings({
        ui: { theme: StringEnum.BAR },
      });
      const modifiedSettings = new Set<string>();

      const result = getDisplayValue(
        'ui.theme',
        settings,
        mergedSettings,
        modifiedSettings,
      );
      expect(result).toBe('Bar*');
    });

    it('passes through unknown values verbatim', () => {
      vi.mocked(getSettingsSchema).mockReturnValue({
        ui: {
          properties: {
            theme: { ...SETTING },
          },
        },
      } as unknown as SettingsSchemaType);
      const settings = makeMockSettings({ ui: { theme: 'xyz' } });
      const mergedSettings = makeMockSettings({ ui: { theme: 'xyz' } });
      const modifiedSettings = new Set<string>();

      const result = getDisplayValue(
        'ui.theme',
        settings,
        mergedSettings,
        modifiedSettings,
      );
      expect(result).toBe('xyz*');
    });

    it('shows the default value for string enums', () => {
      vi.mocked(getSettingsSchema).mockReturnValue({
        ui: {
          properties: {
            theme: { ...SETTING, default: StringEnum.BAR },
          },
        },
      } as unknown as SettingsSchemaType);
      const modifiedSettings = new Set<string>();

      const result = getDisplayValue(
        'ui.theme',
        makeMockSettings({}),
        makeMockSettings({}),
        modifiedSettings,
      );
      expect(result).toBe('Bar');
    });

    it('renders an unset enum default without exposing undefined', () => {
      vi.mocked(getSettingsSchema).mockReturnValue({
        ui: {
          properties: {
            theme: { ...SETTING, default: undefined },
          },
        },
      } as unknown as SettingsSchemaType);

      expect(
        getDisplayValue(
          'ui.theme',
          makeMockSettings({}),
          makeMockSettings({}),
          new Set(),
        ),
      ).toBe('(not set)');
    });
  });

  it('should show value without * when setting matches default', () => {
    const settings = makeMockSettings({
      ui: { requiresRestart: false },
    }); // false matches default, so no *
    const mergedSettings = makeMockSettings({
      ui: { requiresRestart: false },
    });
    const modifiedSettings = new Set<string>();

    const result = getDisplayValue(
      'ui.requiresRestart',
      settings,
      mergedSettings,
      modifiedSettings,
    );
    expect(result).toBe('false*');
  });

  it('should show default value when setting is not in scope', () => {
    const settings = makeMockSettings({}); // no setting in scope
    const mergedSettings = makeMockSettings({
      ui: { requiresRestart: false },
    });
    const modifiedSettings = new Set<string>();

    const result = getDisplayValue(
      'ui.requiresRestart',
      settings,
      mergedSettings,
      modifiedSettings,
    );
    expect(result).toBe('false'); // shows default value
  });

  it('should show value with * when changed from default', () => {
    const settings = makeMockSettings({ ui: { requiresRestart: true } }); // true is different from default (false)
    const mergedSettings = makeMockSettings({
      ui: { requiresRestart: true },
    });
    const modifiedSettings = new Set<string>();

    const result = getDisplayValue(
      'ui.requiresRestart',
      settings,
      mergedSettings,
      modifiedSettings,
    );
    expect(result).toBe('true*');
  });

  it('should show value with * when user changes from default', () => {
    const settings = makeMockSettings({}); // setting doesn't exist in scope originally
    const mergedSettings = makeMockSettings({
      ui: { requiresRestart: false },
    });
    const modifiedSettings = new Set<string>(['ui.requiresRestart']);
    const pendingSettings = makeMockSettings({
      ui: { requiresRestart: true },
    }); // user changed to true

    const result = getDisplayValue(
      'ui.requiresRestart',
      settings,
      mergedSettings,
      modifiedSettings,
      pendingSettings,
    );
    expect(result).toBe('true*'); // changed from default (false) to true
  });

  it('should display auto output language as following user input', () => {
    vi.mocked(getSettingsSchema).mockReturnValue({
      general: {
        type: 'object',
        label: 'General',
        category: 'General',
        requiresRestart: false,
        default: {},
        description: 'General settings.',
        showInDialog: false,
        properties: {
          outputLanguage: {
            type: 'string',
            label: 'Output Language',
            category: 'General',
            requiresRestart: false,
            default: 'auto',
            description: 'LLM output language.',
            showInDialog: true,
          },
        },
      },
    } as unknown as SettingsSchemaType);

    const result = getDisplayValue(
      'general.outputLanguage',
      makeMockSettings({ general: { outputLanguage: 'auto' } }),
      makeMockSettings({ general: { outputLanguage: 'auto' } }),
      new Set<string>(),
    );

    expect(result).toBe('Auto (follow user input)*');
  });
});
