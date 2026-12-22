/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, expectTypeOf } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  GOAL_MAX_ACTIVE_MINUTES_CAP,
  GOAL_MAX_TURNS_CAP,
} from '@qwen-code/qwen-code-core/config/goal-limits.js';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import { HELD_EXPIRY_OPTIONS } from '@qwen-code/qwen-code-core/ipc/inbound-gate.js';
import { OutputFormat } from '@qwen-code/qwen-code-core/output/types.js';
import {
  DEFAULT_SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH,
  SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH_LIMIT,
} from '@qwen-code/qwen-code-core/telemetry/constants.js';
import {
  MAX_WEB_SEARCH_MAX_PER_SESSION,
  MAX_WEB_SEARCH_TIMEOUT_MS,
} from '@qwen-code/qwen-code-core/tools/web-search-constants.js';
import { DEFAULT_QWEN_CUSTOM_IGNORE_FILE_NAMES } from '@qwen-code/qwen-code-core/utils/qwenIgnoreParser.js';
import {
  getSettingsSchema,
  type SettingDefinition,
  type Settings,
  type SettingsSchema,
} from './settingsSchema.js';
import { DAEMON_APPROVAL_MODES } from '@qwen-code/sdk/daemon';
import { advertisedMaxSessions } from '../serve/server/serve-features.js';
import { MergeStrategy } from '../utils/deepMerge.js';
import { PEER_MID_TURN_WINDOW_MS } from '@qwen-code/settings/config/mid-turn-constants.js';
import {
  MAX_CONCURRENT_SUB_SESSIONS_PER_CALLER,
  MAX_CONCURRENT_SUB_SESSIONS_TOTAL,
  MAX_TRACKED_SPAWNED_SESSIONS,
} from '../serve/create-sub-session.js';

describe('SettingsSchema', () => {
  it('bounds dialog numeric settings that previously lacked schema limits', () => {
    const schema = getSettingsSchema();
    expect(schema.review.properties.reverseAuditRounds).toMatchObject({
      type: 'number',
      default: 0,
      minimum: 0,
      showInDialog: true,
    });
    expect(schema.review.properties.reverseAuditRounds).not.toHaveProperty(
      'maximum',
    );
    expect(schema.review.properties.approachRounds).toMatchObject({
      type: 'number',
      default: 0,
      minimum: 0,
      showInDialog: true,
    });
    expect(schema.review.properties.approachRounds).not.toHaveProperty(
      'maximum',
    );
    expect(schema.ui.properties.shellOutputMaxLines).toMatchObject({
      type: 'number',
      default: 5,
      minimum: 0,
      showInDialog: true,
    });
    expect(schema.ui.properties.shellOutputMaxLines).not.toHaveProperty(
      'maximum',
    );
    expect(
      schema.tools.properties.toolSearch.properties.threshold,
    ).toMatchObject({
      type: 'number',
      default: 0,
      minimum: 0,
      maximum: 100,
      showInDialog: true,
    });
  });

  it('defaults regular subagents to background execution and requires a restart', () => {
    expect(
      getSettingsSchema().agents.properties.defaultBackground,
    ).toMatchObject({
      type: 'boolean',
      default: true,
      requiresRestart: true,
      showInDialog: false,
    });
  });

  it('exposes a default-on Generated UI setting that requires restarting its owner', () => {
    expect(
      getSettingsSchema().experimental.properties.generatedUi,
    ).toMatchObject({
      type: 'boolean',
      default: true,
      category: 'Experimental',
      requiresRestart: true,
      showInDialog: true,
    });
  });

  it('declares a replace-only Web Shell approval mode allowlist', () => {
    const { allowedApprovalModes } = getSettingsSchema().ui.properties;
    expect(allowedApprovalModes).toMatchObject({
      type: 'array',
      default: undefined,
      mergeStrategy: MergeStrategy.REPLACE,
      showInDialog: false,
      items: {
        type: 'string',
        // Pinned to the SDK vocabulary rather than restated as a literal, so
        // a permission mode added there without this schema following turns
        // this assertion red instead of shipping a stale editor enum.
        enum: DAEMON_APPROVAL_MODES.filter((mode) => mode !== 'plan'),
      },
    });
    // The key is workspace-restricted; the description is the only in-editor
    // signal, so it must say so (mirrored verbatim into the VSCode schema).
    expect(allowedApprovalModes.description).toMatch(
      /values set in Workspace settings are ignored/,
    );
  });

  it('declares default-on Web Shell sidebar entry switches', () => {
    const { sidebar } = getSettingsSchema().ui.properties;
    expect(sidebar).toMatchObject({
      type: 'object',
      category: 'UI',
      showInDialog: false,
    });
    for (const key of [
      'showPrWatches',
      'showGoals',
      'showArtifacts',
    ] as const) {
      expect(sidebar.properties?.[key]).toMatchObject({
        type: 'boolean',
        default: true,
        category: 'UI',
        requiresRestart: false,
        showInDialog: true,
      });
    }
    expect(sidebar.properties?.showResourceStrip).toMatchObject({
      type: 'boolean',
      default: false,
      category: 'UI',
      requiresRestart: false,
      showInDialog: true,
    });
  });

  describe('getSettingsSchema', () => {
    it('declares the operator-scoped model catalog refresh switch', () => {
      expect(getSettingsSchema().model.properties.catalogRefresh).toMatchObject(
        {
          type: 'boolean',
          default: true,
          requiresRestart: true,
          showInDialog: false,
        },
      );
      expect(
        getSettingsSchema().model.properties.catalogRefresh.description,
      ).toMatch(/values set in Workspace settings are ignored/);
      expect(
        getSettingsSchema().privacy.properties.usageStatisticsEnabled
          .description,
      ).toMatch(/also stops the models.dev catalog refresh/);
    });

    it('declares the workspace-restricted IDE auto-connect switch', () => {
      expect(getSettingsSchema().ide.properties.enabled).toMatchObject({
        type: 'boolean',
        default: false,
        requiresRestart: true,
        showInDialog: true,
      });
      // The key is workspace-restricted; the description is the only
      // in-editor signal, so it must say so (mirrored verbatim into the
      // VSCode schema).
      expect(getSettingsSchema().ide.properties.enabled.description).toMatch(
        /values set in Workspace settings are ignored/,
      );
    });

    it('should describe prompt hooks supported by the runtime', () => {
      const hookProperties =
        getSettingsSchema().hooks.properties.PreToolUse.items.properties?.[
          'hooks'
        ]?.items?.properties;

      expect(hookProperties?.['type']?.enum).toEqual([
        'command',
        'http',
        'prompt',
      ]);
      expect(hookProperties?.['prompt']).toMatchObject({ type: 'string' });
      expect(hookProperties?.['model']).toMatchObject({ type: 'string' });
    });

    it('should declare a hooks setting for every hook event', () => {
      // `disabled` is the only non-event key: the persistent per-hook
      // disable list consumed by the registry and the hooks listing.
      expect(
        Object.keys(getSettingsSchema().hooks.properties ?? {}).sort(),
      ).toEqual([...Object.values(HookEventName), 'disabled'].sort());
    });

    it('should concatenate every hook event across settings scopes', () => {
      const hookProperties = getSettingsSchema().hooks.properties ?? {};
      const eventNames = Object.values(HookEventName);

      expect(
        Object.fromEntries(
          eventNames.map((eventName) => [
            eventName,
            hookProperties[eventName]?.mergeStrategy,
          ]),
        ),
      ).toEqual(
        Object.fromEntries(
          eventNames.map((eventName) => [eventName, MergeStrategy.CONCAT]),
        ),
      );
    });

    it('should declare the persistent disable list as a UNION-merged array', () => {
      expect(getSettingsSchema().hooks.properties.disabled).toMatchObject({
        type: 'array',
        mergeStrategy: MergeStrategy.UNION,
        requiresRestart: false,
      });
    });

    it('should declare the per-hook enabled switch', () => {
      const hookProperties =
        getSettingsSchema().hooks.properties.PreToolUse.items.properties?.[
          'hooks'
        ]?.items?.properties;
      expect(hookProperties?.['enabled']).toMatchObject({ type: 'boolean' });
    });

    it('should allow toggling disableAllHooks without a restart', () => {
      expect(getSettingsSchema().disableAllHooks.requiresRestart).toBe(false);
    });

    it('should contain all expected top-level settings', () => {
      const expectedSettings: Array<keyof Settings> = [
        'mcpServers',
        'general',
        'ui',
        'ide',
        'privacy',
        'telemetry',
        'model',
        'context',
        'tools',
        'mcp',
        'security',
        'advanced',
        'plansDirectory',
        'voiceModel',
        'imageModel',
      ];

      expectedSettings.forEach((setting) => {
        expect(getSettingsSchema()[setting as keyof Settings]).toBeDefined();
      });
    });

    it('accepts none in configuration without adding a TUI off control', () => {
      const { options, jsonSchemaOverride } =
        getSettingsSchema().model.properties.reasoningEffort;

      expect(options?.map((option) => option.value)).toEqual([
        'low',
        'medium',
        'high',
        'xhigh',
        'max',
      ]);
      expect(jsonSchemaOverride).toEqual({
        type: 'string',
        enum: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
      });
      expectTypeOf<
        NonNullable<Settings['model']>['reasoningEffort']
      >().toEqualTypeOf<
        'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | undefined
      >();
      expect(options).not.toContainEqual(
        expect.objectContaining({ value: 'default' }),
      );
    });

    it('should have correct structure for each setting', () => {
      Object.entries(getSettingsSchema()).forEach(([_key, definition]) => {
        expect(definition).toHaveProperty('type');
        expect(definition).toHaveProperty('label');
        expect(definition).toHaveProperty('category');
        expect(definition).toHaveProperty('requiresRestart');
        expect(definition).toHaveProperty('default');
        expect(typeof definition.type).toBe('string');
        expect(typeof definition.label).toBe('string');
        expect(typeof definition.category).toBe('string');
        expect(typeof definition.requiresRestart).toBe('boolean');
      });
    });

    it('registers the autofixPr watch profile section with bounds', () => {
      const section = getSettingsSchema().autofixPr;
      expect(section).toMatchObject({
        type: 'object',
        requiresRestart: false,
        properties: {
          defaultInstructions: { type: 'string', default: '' },
          auditOnStart: { type: 'boolean', default: false },
          maxPushes: {
            type: 'integer',
            default: 20,
            minimum: 1,
            maximum: 100,
          },
          autoCompressContextRatio: {
            type: 'number',
            default: 0.65,
            minimum: 0.2,
            maximum: 0.95,
          },
          trustedBotReportMarkers: { type: 'array' },
        },
      });
    });

    it('should have correct nested setting structure', () => {
      const nestedSettings: Array<keyof Settings> = [
        'general',
        'ui',
        'ide',
        'privacy',
        'model',
        'context',
        'tools',
        'mcp',
        'security',
        'advanced',
      ];

      nestedSettings.forEach((setting) => {
        const definition = getSettingsSchema()[
          setting as keyof Settings
        ] as SettingDefinition;
        expect(definition.type).toBe('object');
        expect(definition.properties).toBeDefined();
        expect(typeof definition.properties).toBe('object');
      });
    });

    it('should not expose the removed dynamic command translation setting', () => {
      expect(getSettingsSchema().general.properties).not.toHaveProperty(
        'dynamicCommandTranslation',
      );
    });

    it('should have accessibility nested properties', () => {
      const schema = getSettingsSchema();
      const enableLoadingPhrases =
        schema.ui?.properties?.accessibility?.properties?.enableLoadingPhrases;
      const customWittyPhrases = schema.ui?.properties?.customWittyPhrases;
      expect(schema.ui?.properties?.accessibility?.properties).toBeDefined();
      expect(enableLoadingPhrases?.type).toBe('boolean');
      expect(enableLoadingPhrases?.default).toBe(false);
      expect(enableLoadingPhrases?.showInDialog).toBe(false);
      expect(enableLoadingPhrases?.description).toMatch(/^Deprecated\./);
      expect(customWittyPhrases?.showInDialog).toBe(false);
      expect(customWittyPhrases?.description).toMatch(/^Deprecated\./);
    });

    it('should have fileFiltering nested properties', () => {
      expect(
        getSettingsSchema().context.properties.fileFiltering.properties
          ?.respectGitIgnore,
      ).toBeDefined();
      expect(
        getSettingsSchema().context.properties.fileFiltering.properties
          ?.respectQwenIgnore,
      ).toBeDefined();
      expect(
        getSettingsSchema().context.properties.fileFiltering.properties
          ?.customIgnoreFiles,
      ).toBeDefined();
      expect(
        getSettingsSchema().context.properties.fileFiltering.properties
          ?.customIgnoreFiles?.type,
      ).toBe('array');
      expect(
        getSettingsSchema().context.properties.fileFiltering.properties
          ?.customIgnoreFiles?.default,
      ).toEqual([...DEFAULT_QWEN_CUSTOM_IGNORE_FILE_NAMES]);
      expect(
        getSettingsSchema().context.properties.fileFiltering.properties
          ?.customIgnoreFiles?.showInDialog,
      ).toBe(false);
      expect(
        getSettingsSchema().context.properties.fileFiltering.properties
          ?.enableRecursiveFileSearch,
      ).toBeDefined();
    });

    it('should keep the ACP session writer lease opt-in', () => {
      expect(
        getSettingsSchema().experimental.properties.sessionWriterLease,
      ).toMatchObject({
        type: 'boolean',
        default: false,
        requiresRestart: true,
        showInDialog: true,
      });
    });

    it('should keep model availability tracking opt-in', () => {
      expect(
        getSettingsSchema().experimental.properties.modelAvailabilityTracking,
      ).toMatchObject({
        type: 'boolean',
        default: false,
        category: 'Experimental',
        requiresRestart: true,
        showInDialog: true,
      });
    });

    // requiresRestart is load-bearing, not decorative: the Workflow tool is
    // registered once while the tool registry is built, so a mid-session
    // toggle would leave the dialog claiming the feature is on while the
    // tool is absent from the registry.
    it('should keep dynamic workflows opt-in and restart-scoped', () => {
      expect(
        getSettingsSchema().tools.properties.workflowsEnabled,
      ).toMatchObject({
        type: 'boolean',
        default: false,
        requiresRestart: true,
        showInDialog: true,
        category: 'Tools',
      });
    });

    it('should warn that an execution sandbox refuses the LSP setting', () => {
      const description =
        getSettingsSchema().tools.properties.lspEnabled?.description ?? '';

      expect(description).toContain('tools.executionSandbox');
      expect(description).toContain('--safe-mode');
    });

    it('should expose cumulative tool result threshold in clearContextOnIdle', () => {
      const threshold =
        getSettingsSchema().context.properties.clearContextOnIdle.properties
          ?.toolResultsTotalCharsThreshold;

      expect(threshold).toBeDefined();
      expect(threshold?.type).toBe('number');
      expect(threshold?.default).toBe(500_000);
      expect(threshold?.requiresRestart).toBe(false);
    });

    it('should have sandboxImage setting under tools', () => {
      expect(getSettingsSchema().tools.properties.sandboxImage).toBeDefined();
      expect(getSettingsSchema().tools.properties.sandboxImage.type).toBe(
        'string',
      );
      expect(getSettingsSchema().tools.properties.sandboxImage.default).toBe(
        undefined,
      );
    });

    it('should define tools.sandbox schema override as boolean or string', () => {
      expect(
        getSettingsSchema().tools.properties.sandbox.jsonSchemaOverride,
      ).toEqual({
        anyOf: [{ type: 'boolean' }, { type: 'string' }],
      });
    });

    it('keeps auto-compaction write bounds aligned with the published schema', () => {
      const threshold =
        getSettingsSchema().context.properties.autoCompactThreshold;
      const bounds = { minimum: 0.01, maximum: 1 };
      expect(threshold).toMatchObject(bounds);
      expect(threshold.jsonSchemaOverride).toMatchObject(bounds);
    });

    // Type and bounds mirror resolveWebSearchTimeoutMs, which accepts only
    // whole numbers in range: without them the write paths accept values the
    // runtime silently replaces with the default. The maximum is core's
    // constant so the schema cannot drift from the runtime contract.
    it('should bound tools.webSearch.timeoutMs to the runtime contract', () => {
      expect(
        getSettingsSchema().tools.properties.webSearch.properties.timeoutMs,
      ).toMatchObject({
        type: 'integer',
        minimum: 1,
        maximum: MAX_WEB_SEARCH_TIMEOUT_MS,
        showInDialog: true,
      });
    });

    it('should bound tools.webSearch.maxPerSession to the runtime contract', () => {
      expect(
        getSettingsSchema().tools.properties.webSearch.properties.maxPerSession,
      ).toMatchObject({
        type: 'integer',
        minimum: 1,
        maximum: MAX_WEB_SEARCH_MAX_PER_SESSION,
        requiresRestart: true,
        showInDialog: true,
      });
    });

    // The bundled Mem0 runtime validates this same field with its own zod copy
    // (mem0-settings.ts `int().min(1).max(30_000).default(5000)`, pinned by
    // mem0-settings.test.ts). Neither copy is derived from the other, so both
    // are asserted against the documented contract in
    // docs/users/features/mem0.md: drifting either one turns a test red.
    it('should bound memory.mem0.timeoutMs to the runtime contract', () => {
      expect(
        getSettingsSchema().memory.properties.mem0.jsonSchemaOverride
          ?.properties.timeoutMs,
      ).toMatchObject({
        type: 'integer',
        minimum: 1,
        maximum: 30_000,
        default: 5000,
      });
    });

    it('should have top-level proxy setting in schema', () => {
      expect(getSettingsSchema().proxy).toBeDefined();
      expect(getSettingsSchema().proxy.type).toBe('string');
      expect(getSettingsSchema().proxy.category).toBe('Advanced');
      expect(getSettingsSchema().proxy.requiresRestart).toBe(true);
      expect(getSettingsSchema().proxy.default).toBe(undefined);
      expect(getSettingsSchema().proxy.showInDialog).toBe(false);
    });

    it('should have general.outputStyle setting in schema', () => {
      const outputStyle = getSettingsSchema().general.properties!.outputStyle;

      expect(outputStyle).toBeDefined();
      expect(outputStyle.type).toBe('string');
      expect(outputStyle.category).toBe('General');
      expect(outputStyle.default).toBe(undefined);
      expect(outputStyle.requiresRestart).toBe(true);
    });

    it('should have plansDirectory setting in schema', () => {
      expect(getSettingsSchema().plansDirectory).toBeDefined();
      expect(getSettingsSchema().plansDirectory.type).toBe('string');
      expect(getSettingsSchema().plansDirectory.category).toBe('Advanced');
      expect(getSettingsSchema().plansDirectory.default).toBe(undefined);
      expect(getSettingsSchema().plansDirectory.requiresRestart).toBe(true);
      expect(getSettingsSchema().plansDirectory.showInDialog).toBe(false);
    });

    it('should have voice model setting in schema', () => {
      const voiceModel = getSettingsSchema().voiceModel;

      expect(voiceModel).toBeDefined();
      expect(voiceModel.type).toBe('string');
      expect(voiceModel.category).toBe('Model');
      expect(voiceModel.default).toBe('');
      expect(voiceModel.requiresRestart).toBe(false);
      expect(voiceModel.showInDialog).toBe(false);
    });

    it('should define the image model setting', () => {
      const imageModel = getSettingsSchema().imageModel;

      expect(imageModel.type).toBe('string');
      expect(imageModel.category).toBe('Model');
      expect(imageModel.default).toBe('');
      expect(imageModel.requiresRestart).toBe(false);
      expect(imageModel.showInDialog).toBe(false);
      expect(imageModel.description).toContain('supportsImageGeneration: true');
    });

    it('should define the advisor model setting', () => {
      const advisorModel = getSettingsSchema().advisorModel;

      expect(advisorModel.type).toBe('string');
      expect(advisorModel.category).toBe('Model');
      expect(advisorModel.default).toBe('');
      expect(advisorModel.requiresRestart).toBe(true);
      expect(advisorModel.showInDialog).toBe(false);
    });

    it('should define the built-in Explore model setting', () => {
      const exploreModel =
        getSettingsSchema().agents.properties.builtin.properties.exploreModel;

      expect(exploreModel.type).toBe('string');
      expect(exploreModel.category).toBe('Model');
      expect(exploreModel.default).toBe('inherit');
      expect(exploreModel.requiresRestart).toBe(true);
      expect(exploreModel.showInDialog).toBe(false);
    });

    it('should keep cross-session messaging on by default', () => {
      // On by default since docs/design/2026-09-14-cross-session-messaging-default-on.md.
      // This value is not what bounds a peer: the inbound gate is (review-class
      // parity, an explicit hold or refuse), with the tighten-only workspace
      // ranking and the per-session inbox token around it.
      const crossSessionMessaging =
        getSettingsSchema().agents.properties.crossSessionMessaging;

      expect(crossSessionMessaging.type).toBe('boolean');
      expect(crossSessionMessaging.default).toBe(true);
      expect(crossSessionMessaging.requiresRestart).toBe(true);
      expect(crossSessionMessaging.showInDialog).toBe(false);
    });

    it('should define the inbound cross-session policy as accept/hold/refuse', () => {
      const crossSessionInbound =
        getSettingsSchema().agents.properties.crossSessionInbound;

      expect(crossSessionInbound.type).toBe('enum');
      // Unset is not a fourth policy: it means approval-mode parity, which
      // the gate derives. A concrete default here would silence that.
      expect(crossSessionInbound.default).toBeUndefined();
      expect(crossSessionInbound.options).toEqual([
        { value: 'accept', label: 'Accept' },
        { value: 'hold', label: 'Hold for review' },
        { value: 'refuse', label: 'Refuse' },
      ]);
      expect(crossSessionInbound.description).toContain(
        'user-minted controllers',
      );
      expect(crossSessionInbound.description).toContain('child processes');
    });

    it('should keep mid-turn cross-session delivery off by default', () => {
      // A peer carries none of this session's user authority, so steering a
      // running turn is opt-in and delivery stays idle-only unless the user
      // says otherwise. The sender has to ask too, so the wording is pinned.
      expect(
        getSettingsSchema().agents.properties.crossSessionMidTurn,
      ).toMatchObject({
        type: 'boolean',
        default: false,
        requiresRestart: false,
        showInDialog: false,
      });
      expect(
        getSettingsSchema().agents.properties.crossSessionMidTurn.description,
      ).toContain('"now"');
      // The fourth qualifying class — a same-user process claiming this
      // session's own review class — is the one nothing authenticates, and
      // the toggle's own surface is where that caveat must not go missing.
      expect(
        getSettingsSchema().agents.properties.crossSessionMidTurn.description,
      ).toContain('which nothing authenticates');
    });

    it('should bound mid-turn cross-session delivery per window', () => {
      // The ceiling is what keeps a chatty peer from holding a busy session.
      // 0 is a real value: mid-turn off without touching the setting above.
      // The default is `PEER_MID_TURN_BUDGET_DEFAULT`, pinned literally so a
      // change on either side of that single source is caught.
      expect(
        getSettingsSchema().agents.properties.crossSessionMidTurnBudget,
      ).toMatchObject({
        type: 'integer',
        default: 3,
        minimum: 0,
        requiresRestart: false,
        showInDialog: false,
      });
      // Three copies of this sentence exist — this description, the
      // `settings.md` row, and the generated JSON schema mirror — and the
      // shipped reader is the authority: `peerMidTurnBudgetOf` clamps a
      // negative to 0, which means mid-turn off, while only an unreadable
      // value takes the default. Pin the clause so a copy edited against that
      // behaviour fails here instead of promising a user the opposite.
      expect(
        getSettingsSchema().agents.properties.crossSessionMidTurnBudget
          .description,
      ).toContain('a negative number is read as 0');
      // The `settings.md` row is the hand-maintained third copy — no
      // generator reads that file — so pin it here too against the shipped
      // reader.
      const settingsMdRow = readFileSync(
        fileURLToPath(
          new URL(
            '../../../../docs/users/configuration/settings.md',
            import.meta.url,
          ),
        ),
        'utf8',
      );
      expect(settingsMdRow).toContain('a negative number is read as `0`');
      // The window figure in both sentences is prose, not a symbol, so it
      // is pinned to the constant by the numeral it must carry — the same
      // literal-vs-symbol shape the default above uses. If the constant
      // moves, this fails until both copies of the prose move with it.
      expect(
        getSettingsSchema().agents.properties.crossSessionMidTurnBudget
          .description,
      ).toContain(`${PEER_MID_TURN_WINDOW_MS / 60000}-minute window`);
      expect(settingsMdRow).toContain(
        `${PEER_MID_TURN_WINDOW_MS / 60000}-minute window`,
      );
      // The held-frame release consequence is the other sentence both
      // hand-written copies must agree on: a held `now` frame released
      // while a turn runs steers that turn and spends budget. Pin the
      // shared clause in both copies so they cannot drift back to the
      // unqualified "held messages are unaffected" claim on one surface.
      expect(
        getSettingsSchema().agents.properties.crossSessionMidTurn.description,
      ).toContain('keeps that marking through release');
      expect(settingsMdRow).toContain('keeps that marking through release');
    });

    it('should offer exactly the hold lifetimes core knows how to parse', () => {
      // Three copies of this vocabulary exist: core's table, these
      // options, and the generated JSON schema. Adding an option here
      // without a core entry fails nowhere -- `parseHeldExpiry` takes its
      // unrecognized branch, logs at debug level (off by default), and
      // returns the five-minute default. A user who hand-edits
      // settings.json to the new value gets a silently shorter review
      // window, with the whole suite green.
      const crossSessionHeldExpiry =
        getSettingsSchema().agents.properties.crossSessionHeldExpiry;

      expect(crossSessionHeldExpiry.options?.map((o) => o.value)).toEqual(
        HELD_EXPIRY_OPTIONS,
      );
      // And the declared default must be one core resolves to a real
      // lifetime, not one that happens to fall back to it.
      expect(HELD_EXPIRY_OPTIONS).toContain(crossSessionHeldExpiry.default);
    });

    it('should define model grade settings', () => {
      const agents = getSettingsSchema().agents.properties;

      expect(agents.modelGrades.jsonSchemaOverride).toEqual({
        type: 'object',
        additionalProperties: { type: 'string' },
      });
      expect(agents.modelGrades.requiresRestart).toBe(true);
      expect(agents.allowedGrades.type).toBe('array');
      expect(agents.allowedGrades.items).toEqual({ type: 'string' });
      expect(agents.allowedGrades.requiresRestart).toBe(true);
    });

    it('should define visionBridgeTimeoutMs as a restart-required bounded integer', () => {
      const timeout = getSettingsSchema().visionBridgeTimeoutMs;

      expect(timeout).toBeDefined();
      expect(timeout.type).toBe('integer');
      expect(timeout.category).toBe('Model');
      expect(timeout.default).toBeUndefined();
      expect(timeout.minimum).toBe(1);
      expect(timeout.maximum).toBe(2_147_483_647);
      expect(timeout.requiresRestart).toBe(true);
      expect(timeout.showInDialog).toBe(false);
    });

    it('should define goalCheckpointTimeoutSeconds as a bounded integer', () => {
      const timeout =
        getSettingsSchema().model.properties.goalCheckpointTimeoutSeconds;

      expect(timeout).toBeDefined();
      expect(timeout.type).toBe('integer');
      expect(timeout.category).toBe('Model');
      expect(timeout.default).toBeUndefined();
      expect(timeout.minimum).toBe(1);
      expect(timeout.maximum).toBe(900);
      expect(timeout.description).toMatch(/^Deprecated\./);
      expect(timeout.requiresRestart).toBe(false);
      expect(timeout.showInDialog).toBe(false);
    });

    it('should bound the Goal cadence ceilings and default them to no ceiling', () => {
      const model = getSettingsSchema().model.properties;

      for (const [key, cap] of [
        ['goalMaxTurns', GOAL_MAX_TURNS_CAP],
        ['goalMaxActiveMinutes', GOAL_MAX_ACTIVE_MINUTES_CAP],
      ] as const) {
        const setting = model[key];
        expect(setting).toBeDefined();
        expect(setting.type).toBe('integer');
        expect(setting.category).toBe('Model');
        // Absent means no ceiling: a cadence is what an operator asks for,
        // not a number the project picks on their behalf.
        expect(setting.default).toBeUndefined();
        expect(setting.minimum).toBe(-1);
        expect(setting.maximum).toBe(cap);
        expect(setting.excludedValues).toEqual([0]);
        expect(setting.requiresRestart).toBe(true);
        expect(setting.showInDialog).toBe(false);
      }
    });

    it('should define count-based model limits as integers', () => {
      const model = getSettingsSchema().model.properties;

      expect(model.maxSessionTurns.type).toBe('integer');
      expect(model.maxToolCallsPerTurn.type).toBe('integer');
    });

    it('should define streamIdleTimeoutMs as a bounded generation setting', () => {
      const streamIdleTimeout =
        getSettingsSchema().model.properties.generationConfig.properties
          ?.streamIdleTimeoutMs;

      expect(streamIdleTimeout).toMatchObject({
        type: 'integer',
        default: undefined,
        minimum: 0,
        maximum: 2_147_483_647,
        requiresRestart: false,
        showInDialog: false,
      });
    });

    it('should define stopHookBlockingCap schema override as a positive integer', () => {
      expect(
        getSettingsSchema().stopHookBlockingCap.jsonSchemaOverride,
      ).toEqual({
        type: 'integer',
        minimum: 1,
        default: 8,
      });
    });

    it('should define telemetry sensitiveSpanAttributeMaxLength as a positive integer', () => {
      const telemetrySchema = getSettingsSchema().telemetry.jsonSchemaOverride;
      expect(
        telemetrySchema.properties?.sensitiveSpanAttributeMaxLength,
      ).toEqual({
        description:
          'Maximum JavaScript string length for each sensitive native OTel span attribute content payload. Default: 1048576 (1 MiB). Maximum: 104857600 (100 MiB). Set lower if your collector or backend rejects large span attributes.',
        type: 'integer',
        minimum: 1,
        maximum: SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH_LIMIT,
        default: DEFAULT_SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH,
      });
    });

    it('should define telemetry userId as a privacy-sensitive string', () => {
      const telemetrySchema = getSettingsSchema().telemetry.jsonSchemaOverride;
      expect(telemetrySchema.properties?.userId).toEqual({
        description:
          'Stable end-user identifier written to GenAI spans as gen_ai.user.id for ARMS session analysis. This value is linkable personal data: prefer a pseudonymous ID, and configure it only when one process represents one user.',
        type: 'string',
      });
    });

    it('should have voice dictation settings under general', () => {
      const voice =
        getSettingsSchema().general.properties.voice.properties ?? {};

      expect(voice.enabled.type).toBe('boolean');
      expect(voice.enabled.default).toBe(false);

      expect(voice.mode.type).toBe('enum');
      expect(voice.mode.default).toBe('hold');
      expect(
        voice.mode.options?.map((o: { value: string }) => o.value),
      ).toEqual(['hold', 'tap']);

      expect(voice.language.type).toBe('string');
      expect(voice.language.default).toBe('');

      expect(voice.keytermsFile.type).toBe('string');
      expect(voice.keytermsFile.default).toBe('');

      expect(voice.refineTranscript.type).toBe('boolean');
      expect(voice.refineTranscript.default).toBe(true);
    });

    it('should have unique categories', () => {
      const categories = new Set();

      // Collect categories from top-level settings
      Object.values(getSettingsSchema()).forEach((definition) => {
        categories.add(definition.category);
        // Also collect from nested properties
        const defWithProps = definition as typeof definition & {
          properties?: Record<string, unknown>;
        };
        if (defWithProps.properties) {
          Object.values(defWithProps.properties).forEach(
            (nestedDef: unknown) => {
              const nestedDefTyped = nestedDef as { category?: string };
              if (nestedDefTyped.category) {
                categories.add(nestedDefTyped.category);
              }
            },
          );
        }
      });

      expect(categories.size).toBeGreaterThan(0);
      expect(categories).toContain('General');
      expect(categories).toContain('UI');
      expect(categories).toContain('Advanced');
    });

    it('marks MCP reconcile inputs as hot-reloadable but startup-only MCP keys as restart-required (sub-task 3)', () => {
      // These three feed the runtime reconcile (mcpServers is the server map;
      // mcp.allowed / mcp.excluded are read by mcpGatingEqual), so they MUST be
      // hot-reloadable — otherwise the SettingsWatcher suppresses MCP-only
      // edits and registerMcpHotReload never fires for the advertised
      // add/remove/restart/gating changes.
      expect(getSettingsSchema().mcpServers.requiresRestart).toBe(false);
      expect(getSettingsSchema().mcp.properties!.allowed.requiresRestart).toBe(
        false,
      );
      expect(getSettingsSchema().mcp.properties!.excluded.requiresRestart).toBe(
        false,
      );
      // serverCommand is consumed once at startup (not part of the reconcile
      // input), so it stays restart-required. The mcp parent node also stays
      // restart-required; the watcher resolves the longest-matching schema key,
      // so the flipped leaves win for allowed/excluded edits regardless.
      expect(
        getSettingsSchema().mcp.properties!.serverCommand.requiresRestart,
      ).toBe(true);
      expect(getSettingsSchema().mcp.requiresRestart).toBe(true);
    });

    it('defines disabled skill levels as a restart-required union setting', () => {
      const disabledLevels =
        getSettingsSchema().skills.properties.disabledLevels;

      expect(disabledLevels.type).toBe('array');
      expect(disabledLevels.default).toBeUndefined();
      expect(disabledLevels.requiresRestart).toBe(true);
      expect(disabledLevels.mergeStrategy).toBe(MergeStrategy.UNION);
      expect(disabledLevels.items?.enum).toEqual([
        'project',
        'user',
        'extension',
        'bundled',
      ]);
    });

    it('defines skills.listing as a restart-required names/full enum defaulting to full', () => {
      const listing = getSettingsSchema().skills.properties.listing;

      expect(listing.type).toBe('enum');
      expect(listing.default).toBe('full');
      expect(listing.requiresRestart).toBe(true);
      expect(listing.options?.map((option) => option.value)).toEqual([
        'names',
        'full',
      ]);
    });

    it('should have consistent default values for boolean settings', () => {
      const checkBooleanDefaults = (schema: SettingsSchema) => {
        Object.entries(schema).forEach(([, definition]) => {
          const def = definition as SettingDefinition;
          if (def.type === 'boolean') {
            // Boolean settings can have boolean or undefined defaults (for optional settings)
            expect(['boolean', 'undefined']).toContain(typeof def.default);
          }
          if (def.properties) {
            checkBooleanDefaults(def.properties);
          }
        });
      };

      checkBooleanDefaults(getSettingsSchema() as SettingsSchema);
    });

    it('keeps Session Workflow opt-in without requiring a restart', () => {
      expect(
        getSettingsSchema().experimental.properties.sessionWorkflow,
      ).toMatchObject({
        type: 'boolean',
        default: false,
        requiresRestart: false,
        showInDialog: true,
      });
    });

    it('should have showInDialog property configured', () => {
      // Check that user-facing settings are marked for dialog display
      expect(getSettingsSchema().general.properties.vimMode.showInDialog).toBe(
        true,
      );
      expect(getSettingsSchema().ide.properties.enabled.showInDialog).toBe(
        true,
      );
      expect(
        getSettingsSchema().general.properties.enableAutoUpdate.showInDialog,
      ).toBe(true);
      expect(
        getSettingsSchema().ui.properties.hideWindowTitle.showInDialog,
      ).toBe(false);
      expect(getSettingsSchema().ui.properties.hideTips.showInDialog).toBe(
        true,
      );
      expect(
        getSettingsSchema().ui.properties.showResponseTokensPerSecond
          .showInDialog,
      ).toBe(true);
      expect(
        getSettingsSchema().privacy.properties.usageStatisticsEnabled
          .showInDialog,
      ).toBe(true);

      // Check that advanced settings are hidden from dialog
      expect(getSettingsSchema().security.properties.auth.showInDialog).toBe(
        false,
      );
      expect(getSettingsSchema().tools.properties.freeform.showInDialog).toBe(
        false,
      );
      expect(getSettingsSchema().permissions.showInDialog).toBe(false);
      expect(getSettingsSchema().mcpServers.showInDialog).toBe(false);
      expect(getSettingsSchema().telemetry.showInDialog).toBe(false);

      // Check that some settings are appropriately hidden
      expect(getSettingsSchema().ui.properties.theme.showInDialog).toBe(true);
      expect(getSettingsSchema().ui.properties.customThemes.showInDialog).toBe(
        false,
      ); // Managed via theme editor
      expect(getSettingsSchema().ui.properties.accessibility.showInDialog).toBe(
        false,
      );
      expect(
        getSettingsSchema().context.properties.fileFiltering.showInDialog,
      ).toBe(false);
      expect(
        getSettingsSchema().general.properties.preferredEditor.showInDialog,
      ).toBe(true);
      expect(
        getSettingsSchema().advanced.properties.autoConfigureMemory
          .showInDialog,
      ).toBe(false);
    });

    it('should define the web shell brand as deployment-only configuration', () => {
      const brand = getSettingsSchema().ui.properties.brand;

      expect(brand.type).toBe('object');
      // Edited in settings.json, not from the in-browser Settings page: brand
      // is deployment identity, not a preference one viewer of a workspace
      // should be able to change for everyone else.
      expect(brand.showInDialog).toBe(false);

      const { name, logoPath } = brand.properties;
      expect(name.type).toBe('string');
      expect(name.default).toBe('');
      expect(name.showInDialog).toBe(false);
      expect(logoPath.type).toBe('string');
      expect(logoPath.default).toBe('');
      expect(logoPath.showInDialog).toBe(false);
    });

    it('should define Markdown render mode as a user-facing UI enum', () => {
      const renderMode = getSettingsSchema().ui.properties.renderMode;

      expect(renderMode.type).toBe('enum');
      expect(renderMode.default).toBe('render');
      expect(renderMode.requiresRestart).toBe(false);
      expect(renderMode.showInDialog).toBe(true);
      expect(renderMode.options).toEqual([
        { value: 'render', label: 'Render visual previews' },
        { value: 'raw', label: 'Show raw source' },
      ]);
    });

    it('should have useTerminalBuffer in ui settings', () => {
      const useTerminalBuffer =
        getSettingsSchema().ui.properties.useTerminalBuffer;
      expect(useTerminalBuffer).toBeDefined();
      expect(useTerminalBuffer.type).toBe('boolean');
      expect(useTerminalBuffer.default).toBe(true);
      expect(useTerminalBuffer.showInDialog).toBe(true);
      expect(useTerminalBuffer.requiresRestart).toBe(true);
    });

    it('should have mouseTracking in ui settings', () => {
      const mouseTracking = getSettingsSchema().ui.properties.mouseTracking;
      expect(mouseTracking).toBeDefined();
      expect(mouseTracking.type).toBe('boolean');
      expect(mouseTracking.default).toBe(true);
      expect(mouseTracking.showInDialog).toBe(true);
      expect(mouseTracking.requiresRestart).toBe(true);
    });

    it('should have arrowKeysScrollTranscript in ui settings', () => {
      const arrowKeysScrollTranscript =
        getSettingsSchema().ui.properties.arrowKeysScrollTranscript;
      expect(arrowKeysScrollTranscript).toBeDefined();
      expect(arrowKeysScrollTranscript.type).toBe('boolean');
      // Default must stay false — bare ↑/↓ are input-history keys.
      expect(arrowKeysScrollTranscript.default).toBe(false);
      expect(arrowKeysScrollTranscript.showInDialog).toBe(true);
      expect(arrowKeysScrollTranscript.requiresRestart).toBe(false);
    });

    it('should expose tool call details as a live UI setting', () => {
      const showToolCallDetails =
        getSettingsSchema().ui.properties.showToolCallDetails;
      expect(showToolCallDetails).toBeDefined();
      expect(showToolCallDetails.type).toBe('boolean');
      expect(showToolCallDetails.default).toBe(true);
      expect(showToolCallDetails.showInDialog).toBe(true);
      expect(showToolCallDetails.requiresRestart).toBe(false);
      expect(showToolCallDetails.description).toContain(
        'click the summary to expand it and the first row of the expanded group to collapse it again',
      );
    });

    it('should have showToolCallArgs in ui settings', () => {
      const showToolCallArgs =
        getSettingsSchema().ui.properties.showToolCallArgs;
      expect(showToolCallArgs).toBeDefined();
      expect(showToolCallArgs.type).toBe('boolean');
      // Default must stay false — the compact tool view is the baseline.
      expect(showToolCallArgs.default).toBe(false);
      expect(showToolCallArgs.showInDialog).toBe(true);
      // Read at render time, so no restart is needed.
      expect(showToolCallArgs.requiresRestart).toBe(false);
    });

    it('should expose response tokens/sec as an opt-in UI setting', () => {
      const responseTokensPerSecond =
        getSettingsSchema().ui.properties.showResponseTokensPerSecond;
      expect(responseTokensPerSecond).toBeDefined();
      expect(responseTokensPerSecond.type).toBe('boolean');
      expect(responseTokensPerSecond.default).toBe(false);
      expect(responseTokensPerSecond.showInDialog).toBe(true);
      expect(responseTokensPerSecond.requiresRestart).toBe(true);
    });

    it('should pin serve limits to the runtime defaults', () => {
      const serve = getSettingsSchema().serve.properties;
      expect(serve.maxSessions.type).toBe('integer');
      expect(serve.maxSessions.minimum).toBe(0);
      expect(serve.maxSessions.default).toBe(advertisedMaxSessions(undefined));
      expect(serve.maxSessions.requiresRestart).toBe(true);
      expect(serve.maxConcurrentSubSessionsPerCaller.default).toBe(
        MAX_CONCURRENT_SUB_SESSIONS_PER_CALLER,
      );
      expect(serve.maxConcurrentSubSessionsTotal.default).toBe(
        MAX_CONCURRENT_SUB_SESSIONS_TOTAL,
      );
      // The runtime clamps the total cap to the tracked-id set size; the
      // schema maximum must match so editors reject values that the daemon
      // would otherwise silently clamp.
      expect(serve.maxConcurrentSubSessionsTotal.maximum).toBe(
        MAX_TRACKED_SPAWNED_SESSIONS,
      );
      expect(serve.autofixPr.properties.maxConcurrentRounds.type).toBe(
        'integer',
      );
      expect(serve.autofixPr.properties.maxConcurrentRounds.minimum).toBe(1);
      expect(serve.autofixPr.properties.maxConcurrentRounds.maximum).toBe(16);
      const audit = serve.autofixPr.properties.audit.properties;
      expect(audit.enabled.default).toBe(false);
      expect(audit.modelServiceId.default).toBe('');
      expect(audit.fallbackModelServiceIds.jsonSchemaOverride.maxItems).toBe(8);
      expect(audit.reasoningEffort.default).toBe('max');
      expect(audit.openEndedCleanRounds.default).toBe(2);
      expect(audit.openEndedCleanRounds.minimum).toBe(1);
      expect(audit.openEndedCleanRounds.maximum).toBe(5);
      expect(audit.maxAuditRounds.default).toBe(5);
      expect(audit.maxAuditRounds.minimum).toBe(1);
      expect(audit.maxAuditRounds.maximum).toBe(10);
      expect(audit.adversarial.default).toBe(true);
      expect(audit.maxConcurrentAudits.default).toBe(2);
      expect(audit.maxConcurrentAudits.minimum).toBe(1);
      expect(audit.maxConcurrentAudits.maximum).toBe(8);
      expect(audit.auditTimeoutMs.default).toBe(900_000);
      expect(audit.auditTimeoutMs.minimum).toBe(60_000);
      expect(audit.auditTimeoutMs.maximum).toBe(3_600_000);
      const repair = serve.autofixPr.properties.repair.properties;
      expect(repair.modelServiceId.default).toBe('');
      expect(repair.fallbackModelServiceIds.jsonSchemaOverride.maxItems).toBe(
        8,
      );
      expect(repair.escalationModelServiceId.default).toBe('');
      expect(repair.escalateAfterConsecutiveFailures.default).toBe(2);
      expect(repair.escalateAfterConsecutiveFailures.minimum).toBe(1);
      expect(repair.escalateAfterConsecutiveFailures.maximum).toBe(10);
      expect(repair.cooldownMs.default).toBe(120_000);
      expect(repair.cooldownMs.minimum).toBe(5_000);
      expect(repair.cooldownMs.maximum).toBe(3_600_000);
    });

    it('should infer Settings type correctly', () => {
      // This test ensures that the Settings type is properly inferred from the schema
      const settings: Settings = {
        ui: {
          theme: 'dark',
          renderMode: 'raw',
        },
        context: {
          includeDirectories: ['/path/to/dir'],
          loadFromIncludeDirectories: true,
        },
      };

      // TypeScript should not complain about these properties
      expect(settings.ui?.theme).toBe('dark');
      expect(settings.ui?.renderMode).toBe('raw');
      expect(settings.context?.includeDirectories).toEqual(['/path/to/dir']);
      expect(settings.context?.loadFromIncludeDirectories).toBe(true);
    });

    it('should have includeDirectories setting in schema', () => {
      expect(
        getSettingsSchema().context?.properties.includeDirectories,
      ).toBeDefined();
      expect(
        getSettingsSchema().context?.properties.includeDirectories.type,
      ).toBe('array');
      expect(
        getSettingsSchema().context?.properties.includeDirectories.category,
      ).toBe('Context');
      expect(
        getSettingsSchema().context?.properties.includeDirectories.default,
      ).toEqual([]);
    });

    it('should define context.fileName schema override as string or string array', () => {
      expect(
        getSettingsSchema().context?.properties.fileName.jsonSchemaOverride,
      ).toEqual({
        anyOf: [
          { type: 'string' },
          { type: 'array', items: { type: 'string' } },
        ],
      });
    });

    it('should define context.importFormat as tree or flat', () => {
      const importFormat = getSettingsSchema().context?.properties.importFormat;

      expect(importFormat.type).toBe('enum');
      expect(importFormat.options).toEqual([
        { value: 'tree', label: 'Tree' },
        { value: 'flat', label: 'Flat' },
      ]);
    });

    it('should allow stream-json as an output.format the runtime honors', () => {
      // The runtime reads `output.format` from settings.json via
      // `normalizeOutputFormat`, which returns `OutputFormat.STREAM_JSON` for
      // `"stream-json"` — a documented, first-class CLI output format. The
      // settings schema drives VS Code validation of `.qwen/settings.json`, so
      // it must not reject a value the runtime accepts and runs.
      const format = getSettingsSchema().output?.properties.format;

      expect(format.type).toBe('enum');
      const values = format.options?.map((o: { value: string }) => o.value);
      // Pin the options to the full runtime enum, array-derived (order
      // included) so a removed, added, or reordered core format fails this
      // test until the schema follows.
      expect(values).toEqual(Object.values(OutputFormat));
    });

    it('should have loadFromIncludeDirectories setting in schema', () => {
      expect(
        getSettingsSchema().context?.properties.loadFromIncludeDirectories,
      ).toBeDefined();
      expect(
        getSettingsSchema().context?.properties.loadFromIncludeDirectories.type,
      ).toBe('boolean');
      expect(
        getSettingsSchema().context?.properties.loadFromIncludeDirectories
          .category,
      ).toBe('Context');
      expect(
        getSettingsSchema().context?.properties.loadFromIncludeDirectories
          .default,
      ).toBe(false);
    });

    it('should have folderTrustFeature setting in schema', () => {
      expect(
        getSettingsSchema().security.properties.folderTrust.properties.enabled,
      ).toBeDefined();
      expect(
        getSettingsSchema().security.properties.folderTrust.properties.enabled
          .type,
      ).toBe('boolean');
      expect(
        getSettingsSchema().security.properties.folderTrust.properties.enabled
          .category,
      ).toBe('Security');
      expect(
        getSettingsSchema().security.properties.folderTrust.properties.enabled
          .default,
      ).toBe(false);
      expect(
        getSettingsSchema().security.properties.folderTrust.properties.enabled
          .showInDialog,
      ).toBe(false);
    });

    it('should have debugKeystrokeLogging setting in schema', () => {
      expect(
        getSettingsSchema().general.properties.debugKeystrokeLogging,
      ).toBeDefined();
      expect(
        getSettingsSchema().general.properties.debugKeystrokeLogging.type,
      ).toBe('boolean');
      expect(
        getSettingsSchema().general.properties.debugKeystrokeLogging.category,
      ).toBe('General');
      expect(
        getSettingsSchema().general.properties.debugKeystrokeLogging.default,
      ).toBe(false);
      expect(
        getSettingsSchema().general.properties.debugKeystrokeLogging
          .requiresRestart,
      ).toBe(false);
      expect(
        getSettingsSchema().general.properties.debugKeystrokeLogging
          .showInDialog,
      ).toBe(false);
      expect(
        getSettingsSchema().general.properties.debugKeystrokeLogging
          .description,
      ).toBe('Enable debug logging of keystrokes to the console.');
    });

    it('should define advanced.dnsResolutionOrder as ipv4first or verbatim', () => {
      const dnsResolutionOrder =
        getSettingsSchema().advanced.properties.dnsResolutionOrder;

      expect(dnsResolutionOrder.type).toBe('enum');
      expect(dnsResolutionOrder.options).toEqual([
        { value: 'ipv4first', label: 'IPv4 First' },
        { value: 'verbatim', label: 'Verbatim' },
      ]);
    });
  });
});
