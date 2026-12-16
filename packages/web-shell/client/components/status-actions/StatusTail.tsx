/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { X } from 'lucide-react';
import { useEffect, useState, type ReactNode, type RefObject } from 'react';
import { followupKey } from '../../daemon/useDaemonFollowupSuggestion';
import type { EditorHandle } from '../../hooks/useComposerCore';
import { useI18n } from '../../i18n';
import { fillComposerSuggestion } from '../followup-suggestion-fill';
import { SessionActionSheet } from '../sidebar/SessionActionSheet';
import { Button } from '../ui/button';
import { statusActions, type StatusInput } from './actions';
import { statusMessages } from './messages';
import { usePrSuggestions, type PrSuggestionOptions } from './PrSuggestions';

interface Settings {
  settings: readonly { key: string; values: { effective?: unknown } }[];
}

interface Options extends Omit<StatusInput, 'sessionId' | 'checkout'> {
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
  suggestions?: readonly string[];
  empty: boolean;
  editorRef: RefObject<Pick<
    EditorHandle,
    'getText' | 'insertText' | 'isShellMode'
  > | null>;
  expand: () => void;
  onGit: () => void;
  onTasks?: () => void;
}

export function useStatusTail(options: Options) {
  const {
    leading,
    sessionKey,
    blocked,
    summary,
    editorRef,
    onTasks,
    suggestions,
  } = options;
  const { language } = useI18n();
  const text = statusMessages[language];
  const [dismissed, setDismissed] = useState<string>();
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
  const [draftNotice, setDraftNotice] = useState<'shell' | 'refused'>();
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
    !blocked &&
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
    options.prOptions,
  );
  const items = visible
    ? statusActions(
        { ...options, checkout, sessionId: connection.sessionId },
        Date.now(),
      ).filter(({ kind, number }) => {
        if (quick && number !== undefined) return false;
        if (kind === 'failed' && (!options.showTasks || !onTasks)) return false;
        if (kind === 'draft' && !options.empty) return false;
        const key = followupKey(kind === 'draft' ? text.prompt : text[kind]);
        return !suggestions?.some((s) => followupKey(s) === key);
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
  useEffect(() => {
    setDraftNotice(undefined);
  }, [sessionKey, visible]);
  const content = quick ? (
    <>
      {leading}
      {quick.tail}
    </>
  ) : (
    leading
  );
  if (!items.length) return { leadingTail: content, prDetails: quick?.details };
  const leadingTail = (
    <>
      {content}
      <div
        role="group"
        aria-label={text.title}
        className="mt-3 flex min-w-0 flex-wrap items-center gap-1 text-sm"
      >
        <span className="text-muted-foreground">{text.title}</span>
        {items.map(({ kind, number, expires }) => (
          <Button
            key={kind}
            variant="outline"
            type="button"
            className="h-auto min-h-9 max-w-full whitespace-normal break-words pointer-coarse:min-h-[44px]"
            onClick={(event) => {
              event.stopPropagation();
              if (Date.now() >= expires) return;
              if (kind === 'git') options.onGit();
              else if (kind === 'failed') onTasks?.();
              else if (kind === 'draft') {
                const outcome = fillComposerSuggestion(
                  editorRef.current,
                  text.prompt,
                  { expand: options.expand },
                );
                setDraftNotice(
                  outcome === 'shell'
                    ? 'shell'
                    : outcome === 'filled'
                      ? undefined
                      : 'refused',
                );
              } else setTrigger(event.currentTarget);
            }}
          >
            {text[kind]}
            {number !== undefined && ` · #${number}`}
          </Button>
        ))}
        <Button
          variant="ghost"
          type="button"
          className="size-9 pointer-coarse:size-[44px]"
          aria-label={text.dismiss}
          onClick={() => setDismissed(sessionKey)}
        >
          <X aria-hidden="true" />
        </Button>
        <span role="status" className="text-muted-foreground">
          {draftNotice === 'shell'
            ? text.draftShellRefused
            : draftNotice === 'refused'
              ? text.draftRefused
              : ''}
        </span>
      </div>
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
    </>
  );
  return { leadingTail, prDetails: quick?.details };
}
