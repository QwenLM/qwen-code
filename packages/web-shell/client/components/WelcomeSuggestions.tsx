/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { SparklesIcon } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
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
import { useI18n } from '../i18n';
import type { EditorHandle } from '../hooks/useComposerCore';
import { Button } from './ui/button';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from './ui/tooltip';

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

export function useFirstTaskSuggestions(
  {
    capabilities,
    status,
  }: Pick<DaemonWorkspaceContextValue, 'capabilities' | 'status'>,
  sessionId: string | undefined,
  cwd: string | undefined,
) {
  const [visitedSession, setVisitedSession] = useState(false);
  useEffect(() => {
    if (sessionId && capabilities?.firstTaskAvailable) setVisitedSession(true);
  }, [sessionId, capabilities?.firstTaskAvailable]);
  const workspace =
    cwd &&
    !sessionId &&
    !visitedSession &&
    status === 'connected' &&
    capabilities?.firstTaskAvailable === true
      ? capabilities.workspaces?.find(
          (entry) =>
            entry.primary &&
            entry.trusted === true &&
            !entry.ssh &&
            entry.kind !== 'live' &&
            entry.cwd === cwd,
        )
      : undefined;
  const renderFirstTasks = useCallback(
    (editor: EditorHandle) =>
      workspace ? (
        <FirstTaskSuggestions workspace={workspace} editor={editor} />
      ) : null,
    [workspace],
  );
  return workspace ? renderFirstTasks : undefined;
}

export function FirstTaskSuggestions({
  workspace,
  editor,
}: {
  workspace: WebShellWelcomeSuggestionRenderProps['workspace'];
  editor: Pick<
    EditorHandle,
    'hasInput' | 'getText' | 'isShellMode' | 'setText'
  >;
}) {
  const { t } = useI18n();
  const suggestions = [
    { title: t('welcome.explore'), prompt: t('welcome.explorePrompt') },
    { title: t('welcome.run'), prompt: t('welcome.runPrompt') },
  ];
  return (
    <WelcomeSuggestions
      compact
      workspace={workspace}
      label={t('welcome.taskSuggestions')}
      suggestions={suggestions}
      onSelect={(index) => {
        if (!editor.isShellMode() && !editor.hasInput() && !editor.getText()) {
          editor.setText(suggestions[index]!.prompt);
        }
      }}
    />
  );
}

export function WelcomeSuggestions({
  compact,
  label,
  render,
  ...props
}: WebShellWelcomeSuggestionRenderProps & {
  label: string;
  compact?: boolean;
  render?: WebShellWelcomeSuggestionsOptions['render'];
}) {
  if (render) return <>{render(props)}</>;

  return (
    <ul
      role="list"
      aria-label={label}
      className={
        compact
          ? 'm-0 mb-1 flex list-none justify-center gap-1 p-0 [&_button]:min-h-11'
          : 'mx-0 mt-0 mb-2 flex list-none flex-col p-0'
      }
    >
      <TooltipProvider>
        {props.suggestions.map(({ title, description, prompt }, index) => (
          <li
            key={`${index}:${prompt}`}
            className={
              compact
                ? 'min-w-0'
                : 'min-w-0 border-b border-border/60 last:border-b-0'
            }
          >
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  className="h-auto w-full cursor-pointer justify-start gap-2.5 rounded-md px-3 py-1.5 text-start text-[13px] font-normal text-foreground hover:bg-accent/70 dark:hover:bg-accent/70"
                  onClick={() => props.onSelect(index)}
                >
                  <SparklesIcon
                    aria-hidden="true"
                    strokeWidth={1.75}
                    className="size-3.5 shrink-0 text-foreground/50 transition-colors group-hover/button:text-foreground/80"
                  />
                  <span className="min-w-0 flex-1 truncate leading-snug">
                    <span className="font-medium text-foreground">{title}</span>
                    {description && (
                      <>
                        {' '}
                        <span className="ms-1.5 text-foreground/55 transition-colors group-hover/button:text-foreground/75">
                          {description}
                        </span>
                      </>
                    )}
                  </span>
                </Button>
              </TooltipTrigger>
              <TooltipContent
                side="top"
                align="start"
                sideOffset={4}
                className="wrap-anywhere"
              >
                {description ? `${title} — ${description}` : title}
              </TooltipContent>
            </Tooltip>
          </li>
        ))}
      </TooltipProvider>
    </ul>
  );
}
