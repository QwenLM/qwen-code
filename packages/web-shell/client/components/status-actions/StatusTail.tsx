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

// Browser setTimeout clamps/overflows delays above 2^31 - 1 ms (~24.85 days);
// cap so a far-future observedAt cannot spin the expireTick re-arm loop.
const MAX_TIMEOUT_MS = 2_147_483_647;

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
  const [expireTick, expire] = useState(0);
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
  const hasQuickTail = Boolean(quick?.tail);
  const items =
    visible && !blocked
      ? statusActions(
          { ...options, checkout, sessionId: connection.sessionId },
          Date.now(),
        ).filter(({ kind, number }) => {
          if (
            number !== undefined &&
            (hasQuickTail || quick?.suppressedPrNumbers.has(number))
          )
            return false;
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
    const delay = Math.min(Math.max(0, deadline - Date.now()), MAX_TIMEOUT_MS);
    const timer = setTimeout(() => expire((n) => n + 1), delay);
    return () => clearTimeout(timer);
  }, [deadline, expireTick]);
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
  const draftGroup = draft ? (
    <div
      role="group"
      aria-label={text.title}
      className="group/status relative mt-3 flex min-w-0 flex-col items-start gap-1.5 pe-8 *:mt-0 pointer-coarse:pe-[44px]"
    >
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
  ) : null;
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
  const sheet = pr && summary && trigger && (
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
      quick?.tail || draftGroup || sheet ? (
        <>
          {leading}
          {quick?.tail}
          {draftGroup}
          {sheet}
        </>
      ) : (
        leading
      ),
    intents,
    prDetails: quick?.details,
    hasStatusActions: hasQuickTail || items.length > 0,
  };
}
