/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isDeepStrictEqual } from 'node:util';
import type {
  Config,
  ContentGeneratorConfig,
  SessionModelRecordPayload,
} from '@qwen-code/qwen-code-core';
import {
  getGptReasoningCapabilities,
  parseModelReasoningCapabilities,
} from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import {
  copyModelPreferences,
  type ModelPreferences,
} from '@qwen-code/qwen-code-core/models/model-preferences.js';
import { QWEN_CODE_SERVE_ENV } from '../../config/acp-channel-fallback.js';
import type { LoadedSettings } from '../../config/settings.js';
import { AGENT_HOST_SESSION_SOURCE_TYPE } from '../../runtime/agent-session-source.js';
import {
  isReasoningOffBySavedPreference,
  isReasoningSelectionSupported,
  isSystemReasoningPolicyDisabled,
  isSystemReasoningPolicyEnabled,
  parseReasoningSelection,
  REASONING_EFFORT_DEFAULT,
  REASONING_EFFORT_NONE,
  type ModelReasoningConfiguration,
  type ReasoningSelection,
} from '../model-configuration.js';
import {
  getSessionModelRouteIdentity,
  recordDaemonSessionModelFromConfig,
  type SessionModelTransitionMeta,
} from '../session-model-persistence.js';
import {
  persistModelReasoningPreference,
  type PersistReasoningPreferenceResult,
} from './reasoning-preference-persistence.js';

export interface SessionReasoningPolicy {
  supports: (value: ReasoningSelection | undefined) => boolean;
  systemDisabled: boolean;
  systemEnabled: boolean;
  keepOff: boolean;
  gptCapabilities: ReturnType<typeof getGptReasoningCapabilities>;
  configuredReasoning: ReturnType<typeof parseModelReasoningCapabilities>;
}

export class SessionEffortPersistence {
  private selection?: ReasoningSelection;
  private workspaceModelPreferences?: ModelPreferences;
  private workspaceSettingsPreferences?: ModelPreferences;

  constructor(
    private readonly config: Config,
    private readonly settings: LoadedSettings,
    private readonly requiresManagedConversationBinding: boolean,
    private readonly reconcile: (
      modelId: string,
      options: { persist: boolean },
    ) => void,
  ) {}

  get records(): boolean {
    return (
      process.env[QWEN_CODE_SERVE_ENV] === '1' &&
      !this.requiresManagedConversationBinding &&
      this.config.getSessionSourceType?.() !== AGENT_HOST_SESSION_SOURCE_TYPE &&
      !this.config.getExecutionEnvironment?.()
    );
  }

  private get persists(): boolean {
    return (
      this.records && this.config.getSessionExecutionEngine?.() !== 'managed'
    );
  }

  get selected(): ReasoningSelection | undefined {
    return this.selection;
  }

  set selected(selection: ReasoningSelection | undefined) {
    this.selection = selection;
  }

  set workspaceModel(model: LoadedSettings['merged']['model']) {
    this.workspaceModelPreferences = copyModelPreferences(model?.preferences);
    this.workspaceSettingsPreferences = copyModelPreferences(
      this.settings.merged.model?.preferences,
    );
  }

  get recorded(): SessionModelRecordPayload['reasoningEffort'] {
    return this.persists && this.selection !== REASONING_EFFORT_DEFAULT
      ? this.selection
      : undefined;
  }

  get effectiveEffort(): SessionModelRecordPayload['previousReasoningEffort'] {
    if (this.recorded !== undefined) return this.recorded;
    const reasoning = this.config.getContentGeneratorConfig?.()?.reasoning;
    if (reasoning === false) return REASONING_EFFORT_NONE;
    return reasoning?.effort;
  }

  resolvePolicy(options: {
    generation: ContentGeneratorConfig | undefined;
    modelReasoning: ModelReasoningConfiguration | undefined;
    requestModel: string;
    thinkingMandatory: boolean;
    defaultReasoning: ContentGeneratorConfig['reasoning'];
  }): SessionReasoningPolicy {
    const {
      generation,
      modelReasoning,
      requestModel,
      thinkingMandatory,
      defaultReasoning,
    } = options;
    const systemDisabled = isSystemReasoningPolicyDisabled(
      this.config,
      this.settings,
    );
    const systemEnabled = isSystemReasoningPolicyEnabled(
      this.config,
      this.settings,
    );
    const savedOff = isReasoningOffBySavedPreference(
      this.config,
      this.settings,
      defaultReasoning,
    );
    const thinkingOff =
      !modelReasoning && generation?.reasoning === false && !savedOff;
    const gptCapabilities = getGptReasoningCapabilities(requestModel);
    const configuredReasoning = parseModelReasoningCapabilities(modelReasoning);
    const gptModel = gptCapabilities !== undefined && !configuredReasoning;
    const canDisable =
      generation?.thinkingMandatory !== true &&
      modelReasoning?.canDisable !== false;
    return {
      systemDisabled,
      systemEnabled,
      keepOff: (thinkingOff || systemDisabled) && canDisable,
      gptCapabilities,
      configuredReasoning,
      supports: (value) =>
        value !== undefined &&
        value !== REASONING_EFFORT_DEFAULT &&
        !(systemDisabled && value !== REASONING_EFFORT_NONE) &&
        !(systemEnabled && value === REASONING_EFFORT_NONE) &&
        !(thinkingOff && value !== REASONING_EFFORT_NONE) &&
        ((gptModel && value !== REASONING_EFFORT_NONE) ||
          isReasoningSelectionSupported(
            requestModel,
            value,
            thinkingMandatory,
            modelReasoning,
          )),
    };
  }

  clear(): void {
    if (!this.records) return;
    if (this.selection === undefined) {
      this.restoreRequestFields();
      this.reconcile(this.config.getModel(), { persist: false });
      return;
    }
    this.selection = REASONING_EFFORT_DEFAULT;
    this.reconcile(this.config.getModel(), { persist: false });
    this.selection = undefined;
    this.restoreRequestFields();
    if (this.config.hasWorkspaceModelReasoningPreference?.()) {
      this.applyWorkspacePreferences();
    } else {
      this.reconcile(this.config.getModel(), { persist: false });
    }
  }

  applyWorkspacePreferences(): void {
    const settingsPreferences = copyModelPreferences(
      this.settings.merged.model?.preferences,
    );
    const preferences =
      this.workspaceModelPreferences !== undefined &&
      this.workspaceSettingsPreferences !== undefined &&
      isDeepStrictEqual(settingsPreferences, this.workspaceSettingsPreferences)
        ? this.workspaceModelPreferences
        : settingsPreferences;
    this.config.setModelPreferences(preferences, 'reasoning');
  }

  restore(value: unknown): void {
    const selection = parseReasoningSelection(value);
    if (!selection || selection === REASONING_EFFORT_DEFAULT || !this.records) {
      return;
    }
    this.selection = selection;
    this.reconcile(this.config.getModel(), { persist: false });
  }

  persistReasoningPreference(
    selection: ReasoningSelection,
    options: {
      bestEffort: boolean;
      defaultReasoning: ContentGeneratorConfig['reasoning'];
      toggleOnly: boolean;
    },
  ): PersistReasoningPreferenceResult {
    const result = persistModelReasoningPreference({
      config: this.config,
      settings: this.settings,
      selection,
      ...options,
    });
    if (result.persisted) {
      this.workspaceModel = this.settings.merged.model;
    }
    return result;
  }

  async setSelection(
    selection: ReasoningSelection | undefined,
    transition?: Pick<
      SessionModelTransitionMeta,
      'previousReasoningEffort' | 'nextReasoningEffort'
    >,
  ): Promise<void> {
    this.selection = selection;
    if (this.persists) {
      if (transition) {
        await recordDaemonSessionModelFromConfig(
          this.config,
          this.recorded,
          transition,
        );
      } else {
        await recordDaemonSessionModelFromConfig(this.config, this.recorded);
      }
    }
  }

  private restoreRequestFields(): void {
    const generation = this.config.getContentGeneratorConfig?.();
    const baseline = this.config.getModelsConfig?.()?.getGenerationConfig?.();
    if (!generation || !baseline) return;
    if (baseline.extra_body !== undefined) {
      generation.extra_body = { ...baseline.extra_body };
    }
    if (baseline.samplingParams !== undefined) {
      generation.samplingParams = { ...baseline.samplingParams };
    }
  }

  modelChangeHooks(): { recordModelChange?: () => Promise<void> } {
    if (!this.records) return {};
    const previousRoute = getSessionModelRouteIdentity(this.config);
    const previousModelId = this.config.getModel()?.trim() || undefined;
    const previousReasoningEffort = this.effectiveEffort;
    return {
      recordModelChange: () =>
        this.recordModelChange(previousRoute, {
          previousModelId,
          previousReasoningEffort,
        }),
    };
  }

  async recordCurrentModel(
    transition?: SessionModelTransitionMeta,
  ): Promise<void> {
    if (this.records) {
      if (transition) {
        await recordDaemonSessionModelFromConfig(
          this.config,
          this.recorded,
          transition,
        );
      } else {
        await recordDaemonSessionModelFromConfig(this.config, this.recorded);
      }
    }
  }

  getModelRouteIdentity(): string {
    return getSessionModelRouteIdentity(this.config);
  }

  async syncReasoningAfterReload(
    previousRoute: string,
    persist: boolean,
  ): Promise<void> {
    this.config.applyReasoningOverrides?.();
    await this.recordModelChange(previousRoute, {
      persist,
      forceReconcile: true,
      recordOnlyOnRouteChange: true,
    });
  }

  async reconcileAfterOverrides(): Promise<void> {
    const recordedBefore = this.recorded;
    this.reconcile(this.config.getModel(), { persist: false });
    if (this.recorded !== recordedBefore) {
      await this.recordCurrentModel();
    }
  }

  async recordModelChange(
    previousRoute?: string,
    options: {
      persist?: boolean;
      forceReconcile?: boolean;
      recordOnlyOnRouteChange?: boolean;
      previousModelId?: string;
      previousReasoningEffort?: SessionModelRecordPayload['previousReasoningEffort'];
    } = {},
  ): Promise<void> {
    const previousReasoningEffort =
      options.previousReasoningEffort ?? this.effectiveEffort;
    const routeChanged =
      previousRoute !== undefined &&
      previousRoute !== getSessionModelRouteIdentity(this.config);
    if (routeChanged && this.config.usesWorkspaceModelPreferences?.()) {
      this.selection = undefined;
    }
    const recordedBefore = this.recorded;
    if (this.selection !== undefined || options.forceReconcile) {
      this.reconcile(this.config.getModel(), {
        persist: options.persist ?? false,
      });
    }
    if (
      !options.recordOnlyOnRouteChange ||
      routeChanged ||
      this.recorded !== recordedBefore
    ) {
      const nextReasoningEffort = this.effectiveEffort;
      const effortChanged =
        previousReasoningEffort !== undefined &&
        nextReasoningEffort !== undefined &&
        previousReasoningEffort !== nextReasoningEffort;
      await this.recordCurrentModel({
        ...(options.previousModelId
          ? { previousModelId: options.previousModelId }
          : {}),
        ...(effortChanged
          ? { previousReasoningEffort, nextReasoningEffort }
          : {}),
      });
    }
  }
}
