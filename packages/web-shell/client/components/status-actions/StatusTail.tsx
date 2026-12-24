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
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useState, type ReactNode, type RefObject } from 'react';
import type { EditorHandle } from '../../hooks/useComposerCore';
import type { WebShellLanguage } from '../../i18n-language';
import { FollowupButton } from '../FollowupSuggestions';
import { SessionActionSheet } from '../sidebar/SessionActionSheet';
import { Button } from '../ui/button';
import {
  isStatusDraftAction,
  isStatusDraftKind,
  statusActions,
  type StatusActionKind,
  type StatusInput,
} from './actions';
import { statusMessages, statusPrompt } from './messages';
import { resolvePrPromptLanguage } from './pr-prompt-language';
import { usePrSuggestions, type PrSuggestionOptions } from './PrSuggestions';

const statusIcons: Record<StatusActionKind, LucideIcon> = {
  review: GitPullRequestIcon,
  checks: GitPullRequestIcon,
  conflict: GitPullRequestIcon,
  git: GitBranchIcon,
  failed: ListXIcon,
  draft: ListChecksIcon,
  integration: ListChecksIcon,
  analyze: ListXIcon,
  retry: ListXIcon,
};

interface Settings {
  settings: readonly { key: string; values: { effective?: unknown } }[];
}

interface Options
  extends Omit<StatusInput, 'sessionId' | 'checkout' | 'skipPrNumbers'> {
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
  const promptLanguage = resolvePrPromptLanguage({
    uiLanguage: options.language,
    settings,
  });
  const promptText = statusMessages[promptLanguage];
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
  const prOptions = options.prOptions
    ? {
        ...options.prOptions,
        promptLanguage: options.prOptions.promptLanguage ?? promptLanguage,
        sessionTarget: options.prOptions.sessionTarget ?? {
          sessionId: connection.sessionId,
          workspaceCwd: options.workspaceCwd,
        },
      }
    : undefined;
  const quick = usePrSuggestions(
    visible &&
      connection.sessionId &&
      options.workspaceCwd &&
      summary?.sessionId === connection.sessionId &&
      summary.workspaceCwd === options.workspaceCwd
      ? summary
      : undefined,
    options.language,
    prOptions,
    (button) => setTrigger(button),
  );
  const items =
    visible && !blocked
      ? statusActions(
          {
            ...options,
            checkout,
            sessionId: connection.sessionId,
            skipPrNumbers: quick?.suppressedPrNumbers,
          },
          Date.now(),
        ).filter(({ kind }) => {
          if (
            (kind === 'failed' || kind === 'analyze' || kind === 'retry') &&
            (!options.showTasks || !onTasks)
          )
            return false;
          return !isStatusDraftKind(kind) || options.empty;
        })
      : [];
  const deadline = Math.min(
    quick?.staleAt ?? Infinity,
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
  useEffect(
    () => setTrigger(null),
    [sessionKey, pr?.number, pr?.kind, quick?.barPrNumber],
  );
  const drafts = items.filter(isStatusDraftAction);
  const views = items.filter(({ kind }) => !isStatusDraftKind(kind));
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
  const prompts = drafts.length ? (
    <div
      role="group"
      aria-label={text.title}
      className="group/status relative mt-3 flex min-w-0 flex-col items-start gap-1.5 pe-8 *:mt-0 pointer-coarse:pe-[44px]"
    >
      {drafts.map((action) => {
        const { kind, expires } = action;
        return (
          <FollowupButton
            key={kind}
            icon={statusIcons[kind]}
            label={text[kind]}
            onClick={(event) => {
              event.stopPropagation();
              const editor = editorRef.current;
              if (Date.now() >= expires || !editor || editor.getText() !== '')
                return;
              options.expand();
              editor.insertText(statusPrompt(promptText, action));
            }}
          />
        );
      })}
      {!views.length && dismiss}
    </div>
  ) : undefined;
  const intents = views.length
    ? {
        title: text.title,
        dismiss,
        items: views.map(({ kind, number, expires }) => ({
          kind,
          icon: statusIcons[kind],
          label:
            number === undefined ? text[kind] : `${text[kind]} · #${number}`,
          onSelect(button: HTMLButtonElement) {
            if (Date.now() >= expires) return;
            if (kind === 'git') options.onGit();
            else if (kind === 'failed') onTasks?.();
            else setTrigger(button);
          },
        })),
      }
    : undefined;
  const sheet = (pr || quick?.bar) && summary && trigger && (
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
  );
  return {
    leadingTail:
      prompts || sheet ? (
        <>
          {leading}
          {prompts}
          {sheet}
        </>
      ) : (
        leading
      ),
    intents,
    prBar: quick?.bar,
    prDetails: quick?.details,
    hasStatusActions: items.length > 0,
    promptLanguage,
  };
}
