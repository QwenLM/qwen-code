/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect } from 'react';
import { guardModelItems, useModelScope } from './ModelScope';
import { useModelShortcuts } from './model-shortcuts';
import { useComposerEffort } from './use-composer-effort';

type ShortcutArgs = Parameters<typeof useModelShortcuts>;
type ComposerArgs = Parameters<typeof useComposerEffort>[0];

export function runModelPick(args: {
  modelId: string;
  source?: 'sheet';
  currentModel: string;
  modelControlsDisabled: boolean;
  rowBlocked: boolean;
  busy: boolean;
  hasDisabledItem: boolean;
  pending: boolean;
  dismiss: () => void;
  select: () => void;
}) {
  if (
    args.modelControlsDisabled ||
    args.busy ||
    args.hasDisabledItem ||
    (args.source === 'sheet' && args.modelId === args.currentModel)
  ) {
    return;
  }
  const active = args.modelId === args.currentModel;
  if (args.rowBlocked) {
    if (active && args.source !== 'sheet') args.dismiss();
    return;
  }
  if (active && args.pending) {
    if (args.source !== 'sheet') args.dismiss();
    return;
  }
  args.select();
  if (args.source !== 'sheet') args.dismiss();
}

export function useChatEditorModelControls({
  modelScope,
  onSelectModel,
  modelShortcutsKey,
  availableModels,
  unavailableModels,
  modelRoutes,
  currentModel,
  modelControlsDisabled,
  reasoning,
  pickerContext,
  onSelectReasoningEffort,
  modelDropdownOpen,
  mobileModelSheet,
  closePickers,
  focus,
}: {
  modelScope: Parameters<typeof useModelScope>[0];
  onSelectModel: Parameters<typeof useModelScope>[1];
  modelShortcutsKey: ShortcutArgs[0];
  availableModels: ShortcutArgs[1];
  unavailableModels: ShortcutArgs[2];
  modelRoutes: ShortcutArgs[3];
  currentModel: string;
  modelControlsDisabled: boolean;
  reasoning: ComposerArgs['reasoning'];
  pickerContext: ComposerArgs['scope'];
  onSelectReasoningEffort: ComposerArgs['onEffort'];
  modelDropdownOpen: boolean;
  mobileModelSheet: boolean;
  closePickers: () => void;
  focus: () => void;
}) {
  const rowBlocked = Boolean(modelScope?.busy && !modelScope.pending);
  const shortcutItems = useModelShortcuts(
    onSelectModel ? modelShortcutsKey : undefined,
    availableModels,
    unavailableModels,
    modelRoutes,
  );
  const modelItems = guardModelItems(shortcutItems, rowBlocked, currentModel);
  const scope = useModelScope(
    modelScope,
    onSelectModel,
    modelItems,
    modelControlsDisabled,
  );
  const choices = useComposerEffort({
    scope: pickerContext,
    currentModel,
    reasoning,
    disabled: modelControlsDisabled,
    onModel: scope.selectModel,
    onEffort: onSelectReasoningEffort,
    open: modelDropdownOpen,
    close: () => {
      closePickers();
      if (!mobileModelSheet) focus();
    },
  });
  const modelBusy = choices.busy || scope.scopeBusy;
  useEffect(() => {
    if (modelControlsDisabled && !modelBusy && !mobileModelSheet) {
      closePickers();
    }
  }, [modelControlsDisabled, modelBusy, mobileModelSheet, closePickers]);
  return { rowBlocked, modelItems, scope, choices, modelBusy };
}
