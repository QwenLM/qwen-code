/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react';
import type { DaemonWorkspaceContextValue } from '../daemon/workspace/types';
import {
  generateWelcomeSuggestions,
  readWelcomeSuggestions,
  refreshWelcomeSuggestions,
  subscribeWelcomeSuggestions,
  welcomeSuggestionsKey,
  type WebShellWelcomeSuggestionRenderProps,
  type WebShellWelcomeSuggestionScope,
  type WebShellWelcomeSuggestionsOptions,
} from '../welcome-suggestions';
import { Button } from './ui/button';

export function useWelcomeSuggestions(
  options: WebShellWelcomeSuggestionsOptions | undefined,
  daemon: DaemonWorkspaceContextValue,
  cwd: string | undefined,
  insertPrompt: (prompt: string) => void,
): WebShellWelcomeSuggestionRenderProps | undefined {
  const { baseUrl, token, restFetch, client, capabilities, status } = daemon;
  const contextKey = options?.contextKey;
  const target =
    cwd &&
    contextKey?.trim() &&
    status === 'connected' &&
    capabilities?.features?.includes('workspace_generation_options')
      ? capabilities.workspaces?.find(
          (entry) =>
            entry.cwd === cwd &&
            entry.trusted === true &&
            entry.kind !== 'live',
        )
      : undefined;
  const id = target?.id;
  const displayName = target?.displayName;
  const key =
    id && contextKey
      ? welcomeSuggestionsKey(baseUrl, id, contextKey)
      : undefined;
  const live = useRef<{
    scope: WebShellWelcomeSuggestionScope | null;
    contextKey?: string;
    client: DaemonWorkspaceContextValue['client'];
    getContext?: WebShellWelcomeSuggestionsOptions['getContext'];
    insertPrompt: (prompt: string) => void;
  } | null>(null);
  const scope = useMemo<WebShellWelcomeSuggestionScope | null>(() => {
    if (!key || !id || !cwd) return null;
    const workspace = { id, cwd, displayName };
    return {
      workspace,
      refreshIfStale: () => {
        const current = live.current;
        if (current?.client !== client || current.contextKey !== contextKey) {
          return Promise.resolve();
        }
        return refreshWelcomeSuggestions(key, () =>
          generateWelcomeSuggestions({
            baseUrl,
            token,
            restFetch,
            workspace,
            getContext: current.getContext,
          }),
        );
      },
    };
  }, [
    baseUrl,
    token,
    restFetch,
    client,
    contextKey,
    key,
    id,
    cwd,
    displayName,
  ]);

  useLayoutEffect(() => {
    live.current = {
      client,
      contextKey,
      getContext: options?.getContext,
      insertPrompt,
      scope,
    };
    return () => {
      live.current = null;
    };
  });

  const lastScope = useRef<WebShellWelcomeSuggestionScope | null | undefined>(
    undefined,
  );
  const onScopeChange = options?.onScopeChange;
  useEffect(() => {
    if (!onScopeChange) {
      lastScope.current = undefined;
    } else if (scope !== lastScope.current) {
      lastScope.current = scope;
      onScopeChange(scope);
    }
  }, [scope, onScopeChange]);

  const subscribe = useCallback(
    (listener: () => void) =>
      key ? subscribeWelcomeSuggestions(key, listener) : () => {},
    [key],
  );
  const getSnapshot = useCallback(
    () => (key ? readWelcomeSuggestions(key) : undefined),
    [key],
  );
  const suggestions = useSyncExternalStore(
    subscribe,
    getSnapshot,
    () => undefined,
  )?.suggestions;
  if (!scope || !suggestions?.length) return undefined;

  return {
    workspace: scope.workspace,
    suggestions,
    onSelect: (index) => {
      const current = live.current;
      const suggestion = suggestions[index];
      if (suggestion && current?.scope === scope) {
        current.insertPrompt(suggestion.prompt);
      }
    },
  };
}

export function WelcomeSuggestions({
  label,
  render,
  ...props
}: WebShellWelcomeSuggestionRenderProps & {
  label: string;
  render?: WebShellWelcomeSuggestionsOptions['render'];
}) {
  if (render) return <>{render(props)}</>;

  return (
    <ul
      role="list"
      aria-label={label}
      className="m-0 grid list-none gap-0.5 px-2 py-1"
    >
      {props.suggestions.map(({ title, description, prompt }, index) => (
        <li key={`${index}:${prompt}`} className="min-w-0">
          <Button
            type="button"
            variant="ghost"
            className="h-auto min-h-8 w-full flex-col items-start gap-0.5 py-1.5 text-start whitespace-normal text-foreground"
            onClick={() => props.onSelect(index)}
          >
            <span className="line-clamp-2 w-full wrap-anywhere">{title}</span>
            {description && (
              <span className="line-clamp-2 w-full text-xs font-normal wrap-anywhere text-foreground/75">
                {description}
              </span>
            )}
          </Button>
        </li>
      ))}
    </ul>
  );
}
