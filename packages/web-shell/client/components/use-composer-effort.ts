/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { ReasoningSelection } from '@qwen-code/sdk/daemon';
import type { DaemonReasoningControls } from '@qwen-code/web-shell/daemon-react-sdk';

export type SelectionResult = void | boolean | Promise<void | boolean>;
type Choice = { id: string; effort: ReasoningSelection };

export function reasoningPreviewSupports(
  reasoning: DaemonReasoningControls,
  value: ReasoningSelection,
): boolean {
  if (value === 'none') return reasoning.canDisable !== false;
  if (reasoning.canEnable === false && !reasoning.enabled) return false;
  if (value === 'default') return true;
  return (
    reasoning.canEnable !== false &&
    reasoning.enableValue !== 'default' &&
    reasoning.efforts.includes(value)
  );
}

function readChoices(key: string): Choice[] {
  if (!key) return [];
  try {
    const data: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(data)
      ? data
          .filter(
            (item) =>
              typeof item?.id === 'string' &&
              [
                'low',
                'medium',
                'high',
                'xhigh',
                'max',
                'none',
                'default',
              ].includes(item.effort),
          )
          .slice(0, 4)
      : [];
  } catch {
    return [];
  }
}

function remember(key: string, choice: Choice) {
  if (!key || !choice.id) return;
  const others = readChoices(key).filter(
    (item) => item.id !== choice.id || item.effort !== choice.effort,
  );
  try {
    localStorage.setItem(key, JSON.stringify([choice, ...others.slice(0, 3)]));
  } catch {
    // The picker also works when browser storage is blocked.
  }
}

export function useComposerEffort({
  scope,
  currentModel,
  reasoning,
  disabled,
  onModel,
  onEffort,
  close,
  open,
}: {
  scope: {
    workspaceId?: string;
    workspaceCwd?: string;
    daemonBaseUrl?: string;
    sessionId?: string | null;
  };
  currentModel: string;
  reasoning?: DaemonReasoningControls;
  disabled: boolean;
  onModel?: (id: string) => SelectionResult;
  onEffort?: (value: ReasoningSelection, source?: 'toggle') => SelectionResult;
  close: () => void;
  open: boolean;
}) {
  const key =
    scope.workspaceCwd || scope.workspaceId
      ? `qwen:composer-effort:${JSON.stringify([scope.daemonBaseUrl, scope.workspaceId, scope.workspaceCwd])}`
      : '';
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<{
    id: string;
    effort?: ReasoningSelection;
    token: symbol;
  }>();
  const request = useRef<symbol | null>(null);
  useLayoutEffect(() => {
    setBusy(false);
    setPending(undefined);
    return () => {
      request.current = null;
    };
  }, [key, scope.sessionId]);

  const selectEffort = useCallback(
    async (value: ReasoningSelection, source?: 'toggle') => {
      if (
        request.current ||
        !onEffort ||
        disabled ||
        !reasoning ||
        !reasoningPreviewSupports(reasoning, value)
      )
        return;
      const token = Symbol();
      request.current = token;
      setBusy(true);
      try {
        const result = await (source
          ? onEffort(value, source)
          : onEffort(value));
        if (token !== request.current || result === false) return;
        remember(key, { id: currentModel, effort: value });
        if (!source) close();
      } catch {
        // The owning surface reports action errors.
      } finally {
        if (token === request.current) {
          request.current = null;
          setBusy(false);
        }
      }
    },
    [onEffort, disabled, reasoning, key, currentModel, close],
  );

  async function selectModel(id: string, effort?: ReasoningSelection) {
    if (request.current || disabled || !onModel) return;
    if (id === currentModel && effort) return selectEffort(effort);
    const token = Symbol();
    request.current = token;
    setBusy(true);
    try {
      const result = onModel(id);
      const success = result instanceof Promise ? await result : result;
      if (request.current !== token) return;
      if (success !== false) {
        setPending({ id, effort, token });
        return;
      }
    } catch {
      if (request.current !== token) return;
    }
    request.current = null;
    setBusy(false);
  }

  // Read the committed target's controls and callback, never the previous render's.
  useLayoutEffect(() => {
    if (!pending || pending.token !== request.current) return;
    request.current = null;
    setPending(undefined);
    setBusy(false);
    if (currentModel !== pending.id || !reasoning || disabled) return;
    if (pending.effort) void selectEffort(pending.effort);
    else
      remember(key, {
        id: currentModel,
        effort: reasoning.enabled ? reasoning.effort : 'none',
      });
  }, [pending, currentModel, reasoning, disabled, selectEffort, key]);
  const active = reasoning?.enabled ? reasoning.effort : 'none';
  return {
    busy,
    selectModel,
    selectEffort,
    recent: open
      ? readChoices(key).filter(
          (item) =>
            item.id !== currentModel ||
            (reasoning &&
              item.effort !== active &&
              reasoningPreviewSupports(reasoning, item.effort)),
        )
      : [],
  };
}
