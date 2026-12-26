/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  Config,
  SessionModelRecordPayload,
} from '@qwen-code/qwen-code-core';
import {
  copyModelPreferences,
  type ModelPreferences,
} from '@qwen-code/qwen-code-core/models/model-preferences.js';
import { QWEN_CODE_SERVE_ENV } from '../../config/acp-channel-fallback.js';
import type { LoadedSettings } from '../../config/settings.js';
import { AGENT_HOST_SESSION_SOURCE_TYPE } from '../../runtime/agent-session-source.js';
import {
  applyReasoningSelection,
  getDefaultReasoningConfig,
  parseReasoningSelection,
  REASONING_EFFORT_DEFAULT,
  type ReasoningSelection,
} from '../model-configuration.js';
import { recordDaemonSessionModelFromConfig } from '../session-model-persistence.js';

export class SessionEffortPersistence {
  private selection?: ReasoningSelection;
  private workspaceModelPreferences?: ModelPreferences;

  constructor(
    private readonly config: Config,
    private readonly settings: LoadedSettings,
    private readonly requiresManagedConversationBinding: boolean,
    private readonly reconcile: (
      modelId: string,
      options: { persist: boolean },
    ) => void,
  ) {}

  private get records(): boolean {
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
  }

  get hasSessionOverride(): boolean {
    return (
      this.records &&
      this.selection !== undefined &&
      this.selection !== REASONING_EFFORT_DEFAULT
    );
  }

  get recorded(): SessionModelRecordPayload['reasoningEffort'] {
    return this.persists && this.selection !== REASONING_EFFORT_DEFAULT
      ? this.selection
      : undefined;
  }

  clear(): void {
    if (!this.records || this.selection === undefined) return;
    this.selection = undefined;
    applyReasoningSelection(
      this.config,
      REASONING_EFFORT_DEFAULT,
      getDefaultReasoningConfig(this.config, this.settings),
    );
    if (this.config.hasWorkspaceModelReasoningPreference?.()) {
      this.config.setModelPreferences(
        this.workspaceModelPreferences ??
          copyModelPreferences(this.settings.merged.model?.preferences),
        'reasoning',
      );
    } else {
      this.reconcile(this.config.getModel(), { persist: false });
    }
  }

  restore(value: unknown): void {
    const selection = parseReasoningSelection(value);
    if (!selection || selection === REASONING_EFFORT_DEFAULT || !this.records) {
      return;
    }
    this.selection = selection;
    this.reconcile(this.config.getModel(), { persist: false });
  }

  async setSelection(selection: ReasoningSelection | undefined): Promise<void> {
    this.selection = selection;
    if (this.persists) {
      await recordDaemonSessionModelFromConfig(this.config, this.recorded);
    }
  }

  async recordModelChange(): Promise<void> {
    this.reconcile(this.config.getModel(), { persist: false });
    if (this.persists) {
      await recordDaemonSessionModelFromConfig(this.config, this.recorded);
    }
  }
}
