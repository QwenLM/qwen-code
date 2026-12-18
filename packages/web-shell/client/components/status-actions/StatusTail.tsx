/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  GitBranchIcon,
  GitPullRequestIcon,
  ListChecksIcon,
  ListXIcon,
  X,
} from 'lucide-react';
import { useEffect, useState, type ReactNode, type RefObject } from 'react';
import type { EditorHandle } from '../../hooks/useComposerCore';
import type { WebShellLanguage } from '../../i18n-language';
import { FollowupButton } from '../FollowupSuggestions';
import { SessionActionSheet } from '../sidebar/SessionActionSheet';
import { Button } from '../ui/button';
import { statusActions, type StatusInput } from './actions';
import { statusMessages } from './messages';
import { usePrSuggestions, type PrSuggestionOptions } from './PrSuggestions';

const statusIcons = {
  review: GitPullRequestIcon,
  checks: GitPullRequestIcon,
  conflict: GitPullRequestIcon,
  git: GitBranchIcon,
  failed: ListXIcon,
  draft: ListChecksIcon,
};

interface Settings {
  settings: readonly { key: string; values: { effective?: unknown } }[];
}

interface Options extends Omit<StatusInput, 'sessionId' | 'checkout'> {
  language: WebShellLanguage;
  prOptions?: PrSuggestionOptions;
  idle: boolean;
  primary: boolean;
  workspaceSettingsState: { status?: Settings; error?: unknown };
  qualifiedWorkspaceSettings?: Settings;
  worktreeResolvedSessionId?: string;
  gitDiffWorkspaceCwd?: string;
  worktreePath?: string;
  showTasks: boolean;
  connection: {
    sessionId?: string;
    workspaceCwd?: string;
    runtimeStopped?: boolean;
    catchingUp?: boolean;
    loadingTranscript?: boolean;
  };
  leading: ReactNode;
  blocked: boolean;
  sessionKey?: string;
  empty: boolean;
  editorRef: RefObject<Pick<EditorHandle, 'getText' | 'insertText'> | null>;
  expand: () => void;
  onGit: () => void;
  onTasks?: () => void;
}

export function useStatusTail(options: Options) {
  const { leading, sessionKey, blocked, summary, editorRef, onTasks } = options;
  const text = statusMessages[options.language];
  const [dismissed, setDismissed] = useState<string>();
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
  const [, expire] = useState(0);
  const { connection, workspaceSettingsState, gitDiffWorkspaceCwd } = options;
  const settings =
    options.primary && !workspaceSettingsState.error
      ? workspaceSettingsState.status
      : options.qualifiedWorkspaceSettings;
  const checkout =
    options.worktreeResolvedSessionId === connection.sessionId &&
    gitDiffWorkspaceCwd
      ? (options.worktreePath ?? gitDiffWorkspaceCwd)
      : undefined;
  const visible =
    (!blocked || options.prOptions?.preparing) &&
    options.idle &&
    sessionKey &&
    dismissed !== sessionKey &&
    !connection.runtimeStopped &&
    !connection.catchingUp &&
    !connection.loadingTranscript &&
    connection.workspaceCwd === options.workspaceCwd &&
    settings &&
    settings.settings.find((s) => s.key === 'ui.enableFollowupSuggestions')
      ?.values.effective !== false;
  const quick = usePrSuggestions(
    visible &&
      connection.sessionId &&
      options.workspaceCwd &&
      summary?.sessionId === connection.sessionId &&
      summary.workspaceCwd === options.workspaceCwd
      ? summary
      : undefined,
    options.language,
    options.prOptions,
  );
  const items =
    visible && !blocked
      ? statusActions(
          { ...options, checkout, sessionId: connection.sessionId },
          Date.now(),
        ).filter(({ kind, number }) => {
          if (quick && number !== undefined) return false;
          if (kind === 'failed' && (!options.showTasks || !onTasks))
            return false;
          return kind !== 'draft' || options.empty;
        })
      : [];
  const deadline = Math.min(
    quick?.expires ?? Infinity,
    ...items.map((item) => item.expires),
  );
  useEffect(() => {
    if (!Number.isFinite(deadline)) return;
    const timer = setTimeout(
      () => expire((n) => n + 1),
      Math.max(0, deadline - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [deadline]);
  const pr = items.find((item) => item.number !== undefined);
  useEffect(() => setTrigger(null), [sessionKey, pr?.number, pr?.kind]);
  const draft = items.find(({ kind }) => kind === 'draft');
  const views = items.filter(({ kind }) => kind !== 'draft');
  const dismiss = (
    <Button
      variant="ghost"
      type="button"
      className="absolute end-0 top-0 size-6 text-muted-foreground opacity-0 group-hover/status:opacity-100 group-focus-within/status:opacity-100 pointer-coarse:size-[44px] pointer-coarse:opacity-100"
      aria-label={text.dismiss}
      onClick={() => setDismissed(sessionKey)}
    >
      <X aria-hidden="true" />
    </Button>
  );
  const prompts = draft ? (
    <div
      role="group"
      aria-label={text.title}
      className="group/status relative mt-3 flex min-w-0 flex-col items-start gap-1.5 pe-8 *:mt-0 pointer-coarse:pe-[44px]"
    >
      {quick?.tail}
      <FollowupButton
        icon={statusIcons.draft}
        label={text.draft}
        onClick={(event) => {
          event.stopPropagation();
          const editor = editorRef.current;
          if (Date.now() >= draft.expires || !editor || editor.getText() !== '')
            return;
          options.expand();
          editor.insertText(text.prompt);
        }}
      />
      {!views.length && dismiss}
    </div>
  ) : (
    quick?.tail
  );
  const intents = views.length > 0 && (
    <div
      role="group"
      aria-label={text.title}
      data-web-shell-intent-chips
      className="group/status relative mb-2 min-w-0 pe-8 pointer-coarse:pe-[44px]"
    >
      <div className="flex flex-wrap items-center gap-1.5 pointer-coarse:flex-nowrap pointer-coarse:overflow-x-auto pointer-coarse:overscroll-x-contain pointer-coarse:scrollbar-none!">
        {views.map(({ kind, number, expires }) => {
          const Icon = statusIcons[kind];
          return (
            <Button
              key={kind}
              type="button"
              variant="outline"
              size="sm"
              className="h-auto min-h-7 max-w-full cursor-pointer rounded-full bg-card px-3 text-start whitespace-normal text-foreground/80 pointer-coarse:min-h-[44px] pointer-coarse:max-w-none pointer-coarse:px-2 pointer-coarse:whitespace-nowrap pointer-coarse:ring-inset"
              onFocus={({ currentTarget }) => {
                if (currentTarget.matches(':focus-visible')) {
                  currentTarget.scrollIntoView({
                    block: 'nearest',
                    inline: 'nearest',
                  });
                }
              }}
              onClick={(event) => {
                event.stopPropagation();
                if (Date.now() >= expires) return;
                if (kind === 'git') options.onGit();
                else if (kind === 'failed') onTasks?.();
                else setTrigger(event.currentTarget);
              }}
            >
              <Icon
                aria-hidden="true"
                className="size-3.5 text-muted-foreground"
              />
              <span className="min-w-0 break-words">
                {number === undefined
                  ? text[kind]
                  : `${text[kind]} · #${number}`}
              </span>
            </Button>
          );
        })}
      </div>
      {dismiss}
      {pr && summary && trigger && (
        <SessionActionSheet
          open
          onOpenChange={(open) => {
            if (!open) setTrigger(null);
          }}
          session={summary}
          label={summary.displayName || summary.sessionId}
          time=""
          completedUnread={false}
          showDetails
          readOnly
          actions={[]}
          returnFocusEl={trigger}
        />
      )}
    </div>
  );
  return {
    leadingTail: prompts ? (
      <>
        {leading}
        {prompts}
      </>
    ) : (
      leading
    ),
    intents,
    prDetails: quick?.details,
    hasStatusActions: !!quick || items.length > 0,
  };
}
