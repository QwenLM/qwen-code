/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import type { ReasoningSelection } from '@qwen-code/sdk/daemon';
import type { DaemonReasoningControls } from '@qwen-code/web-shell/daemon-react-sdk';

export type SelectionResult =
  | void
  | boolean
  | 'queued'
  | Promise<void | boolean | 'queued'>;
export type EffortSelectOptions =
  | 'toggle'
  | { dismiss?: boolean; source?: 'toggle' };
type Choice = { id: string; effort: ReasoningSelection };
const PENDING_CONFIRM_TIMEOUT_MS = 1000;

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

const EFFORT_VALUES: readonly ReasoningSelection[] = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'none',
  'default',
];

function readChoices(key: string): Choice[] {
  if (!key) return [];
  try {
    const data: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (!Array.isArray(data)) return [];
    const seen = new Set<string>();
    const choices: Choice[] = [];
    for (const item of data) {
      if (
        typeof item?.id !== 'string' ||
        !item.id ||
        !EFFORT_VALUES.includes(item.effort)
      ) {
        continue;
      }
      const combo = JSON.stringify([item.id, item.effort]);
      if (seen.has(combo)) continue;
      seen.add(combo);
      choices.push({ id: item.id, effort: item.effort });
      if (choices.length === 4) break;
    }
    return choices;
  } catch {
    return [];
  }
}

function writeChoices(key: string, choices: Choice[]) {
  try {
    localStorage.setItem(key, JSON.stringify(choices));
  } catch {
    // The picker also works when browser storage is blocked.
  }
}

function remember(key: string, choice: Choice) {
  if (!key || !choice.id) return;
  const others = readChoices(key).filter(
    (item) => item.id !== choice.id || item.effort !== choice.effort,
  );
  writeChoices(key, [choice, ...others.slice(0, 3)]);
}

function forget(key: string, choice: Choice) {
  if (!key) return;
  const remaining = readChoices(key).filter(
    (item) => item.id !== choice.id || item.effort !== choice.effort,
  );
  if (remaining.length === 0) {
    try {
      localStorage.removeItem(key);
    } catch {
      // The picker also works when browser storage is blocked.
    }
    return;
  }
  writeChoices(key, remaining);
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
  const sessionId = scope.sessionId;
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<{
    id: string;
    sourceModel: string;
    effort?: ReasoningSelection;
    token: symbol;
    key: string;
    sessionId?: string | null;
  }>();
  const request = useRef<symbol | null>(null);
  useLayoutEffect(() => {
    setBusy(false);
    setPending(undefined);
    return () => {
      request.current = null;
    };
  }, [key, sessionId]);

  const selectEffort = useCallback(
    async (
      value: ReasoningSelection,
      sourceOrOptions?: EffortSelectOptions,
    ) => {
      if (
        request.current ||
        !onEffort ||
        disabled ||
        !reasoning ||
        !reasoningPreviewSupports(reasoning, value)
      )
        return;
      setPending(undefined);
      const source =
        typeof sourceOrOptions === 'string'
          ? sourceOrOptions
          : sourceOrOptions?.source;
      const dismiss =
        typeof sourceOrOptions === 'string'
          ? false
          : (sourceOrOptions?.dismiss ?? !source);
      const token = Symbol();
      request.current = token;
      setBusy(true);
      try {
        const result = await (source
          ? onEffort(value, source)
          : onEffort(value));
        if (token !== request.current || result === false) return;
        remember(key, { id: currentModel, effort: value });
        if (dismiss) close();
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
    if (id === currentModel && effort) return selectEffort(effort);
    if (request.current || disabled || !onModel) return;
    setPending(undefined);
    const token = Symbol();
    request.current = token;
    setBusy(true);
    try {
      const result = onModel(id);
      const success = result instanceof Promise ? await result : result;
      if (request.current !== token) return;
      if (success === 'queued') {
        request.current = null;
        setBusy(false);
        close();
        return;
      }
      if (success !== false) {
        setPending({
          id,
          sourceModel: currentModel,
          effort,
          token,
          key,
          sessionId,
        });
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
    if (!pending) return;
    if (pending.key !== key || pending.sessionId !== sessionId) {
      request.current = null;
      setBusy(false);
      setPending(undefined);
      return;
    }
    if (request.current !== null && pending.token !== request.current) return;
    if (currentModel !== pending.id) {
      if (request.current === null) {
        // Confirmation timed out; keep the held effort until the target
        // arrives, then apply it instead of silently dropping the pick.
        if (!disabled && currentModel === pending.sourceModel) return;
        setPending(undefined);
        return;
      }
      // The displayed model can trail the confirmed connection state by one
      // layout pass. Hold the pending effort until the prop catches up, but
      // release it once the target moves elsewhere or the control is disabled.
      if (!disabled && currentModel === pending.sourceModel) return;
      request.current = null;
      setPending(undefined);
      setBusy(false);
      return;
    }
    if (request.current === pending.token) {
      request.current = null;
      setBusy(false);
    }
    setPending(undefined);
    if (disabled) return;
    if (!pending.effort) {
      if (reasoning) {
        remember(key, {
          id: currentModel,
          effort: reasoning.enabled ? reasoning.effort : 'none',
        });
      }
      return;
    }
    if (!reasoning || !reasoningPreviewSupports(reasoning, pending.effort)) {
      forget(key, { id: currentModel, effort: pending.effort });
      close();
      return;
    }
    void selectEffort(pending.effort);
  }, [
    pending,
    currentModel,
    reasoning,
    disabled,
    selectEffort,
    key,
    sessionId,
    close,
  ]);

  useEffect(() => {
    if (!pending || pending.token !== request.current) return;
    if (currentModel === pending.id) return;
    const timer = setTimeout(() => {
      if (request.current !== pending.token) return;
      request.current = null;
      setBusy(false);
    }, PENDING_CONFIRM_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [pending, currentModel]);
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
