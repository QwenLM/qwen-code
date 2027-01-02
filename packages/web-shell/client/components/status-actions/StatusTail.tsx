/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonClient } from '@qwen-code/sdk/daemon';
import {
  GitBranchIcon,
  GitPullRequestIcon,
  ListChecksIcon,
  ListXIcon,
  X,
  type LucideIcon,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { flushSync } from 'react-dom';
import type { EditorHandle } from '../../hooks/useComposerCore';
import type { WebShellLanguage } from '../../i18n-language';
import { PR_WATCH_ACTIONS_SETTING_KEY } from '../../settings';
import { FollowupButton } from '../FollowupSuggestions';
import type { PrLinkOpener } from '../pr-panel/pr-link';
import { SessionActionSheet } from '../sidebar/SessionActionSheet';
import type { SessionDetailsContentProps } from '../sidebar/SessionDetailsTooltip';
import {
  createSessionPrActions,
  SESSION_PR_ACTIONS_FEATURE,
  SESSION_PR_MERGE_FEATURE,
  SESSION_PR_RETARGET_FEATURE,
  type SessionPrActionHandlers,
} from '../sidebar/session-pr-actions';
import {
  createSessionPrRefreshAction,
  resolveHostSessionPrWorkspaceScope,
  SESSION_PR_REFRESH_FEATURE,
  type HostSessionPrRefreshHost,
} from '../sidebar/session-pr-refresh';
import { Button } from '../ui/button';
import {
  isStatusDraftAction,
  isStatusDraftKind,
  statusActions,
  type StatusActionKind,
  type StatusInput,
} from './actions';
import { statusMessages, statusPrompt } from './messages';
import type { PrBarDirectActionsHostContext } from './pr-bar-direct-actions';
import { resolvePrPromptLanguage } from './pr-prompt-language';
import {
  extractPrActionTemplates,
  serializePrActionTemplates,
} from './pr-prompt-templates';
import {
  createPrSuggestionFillHost,
  isTrustedPrSuggestionWorkspace,
  type PrSuggestionFillEditor,
  type PrSuggestionFillHostHooks,
  type PrSuggestionFillTracker,
} from './pr-suggestion-fill';
import type { InboxPrSyncClient } from '../event-inbox/event-inbox-pr-sync';
import { usePrSuggestions, type PrSuggestionOptions } from './PrSuggestions';

export function usePrSuggestionFillHost(
  connectionRef: { readonly current: { readonly sessionId?: string } },
  getWorkspaceCwd: () => string | undefined,
): PrSuggestionFillHostHooks {
  const [host] = useState(() =>
    createPrSuggestionFillHost(connectionRef, getWorkspaceCwd),
  );
  return host;
}

export interface StatusTailPrHost extends HostSessionPrRefreshHost {
  features?: readonly string[];
  standalone?: boolean;
  requireTrustedWorkspace?: boolean;
  lockedWorkspaceCapability?: { readonly trusted?: boolean };
  openPrLink?: PrLinkOpener | null;
  fillTracker?: PrSuggestionFillTracker;
  expandCollapsed?: boolean;
  workspace?: {
    readonly client: Pick<DaemonClient, 'workspaceByCwd'> &
      Partial<Pick<DaemonClient, 'workspaceJsonRequest'>> &
      InboxPrSyncClient;
    readonly capabilities?: HostSessionPrRefreshHost['workspaceCapabilities'] & {
      readonly features?: readonly string[];
    };
  };
  client?: Pick<DaemonClient, 'workspaceByCwd'> &
    Partial<Pick<DaemonClient, 'workspaceJsonRequest'>> &
    InboxPrSyncClient;
  refreshWorkspace: (cwd: string) => Promise<void> | void;
  onRefreshed?: () => void;
  canSaveTemplate?: boolean;
  setWorkspaceSetting?: (
    scope: 'user',
    key: string,
    value: Record<string, string>,
  ) => Promise<unknown>;
  reloadSettings?: () => Promise<unknown>;
}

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
  settings: readonly {
    key: string;
    values: { user?: unknown; effective?: unknown };
  }[];
}

interface Options
  extends Omit<StatusInput, 'sessionId' | 'checkout' | 'skipPrNumbers'> {
  language: WebShellLanguage;
  prOptions?: PrSuggestionOptions;
  prFillTracker?: PrSuggestionFillTracker;
  openPrLink?: PrLinkOpener | null;
  onRefreshPr?: SessionDetailsContentProps['onRefreshPr'];
  prActions?: SessionPrActionHandlers;
  readOnly?: boolean;
  prHost?: StatusTailPrHost;
  userIntervened?: boolean;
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
    capabilities?: HostSessionPrRefreshHost['connectionCapabilities'] & {
      readonly features?: readonly string[];
    };
    runtimeStopped?: boolean;
    catchingUp?: boolean;
    loadingTranscript?: boolean;
  };
  leading: ReactNode;
  blocked: boolean;
  sessionKey?: string;
  empty: boolean;
  editorRef: RefObject<
    | (Pick<EditorHandle, 'getText' | 'insertText'> &
        Partial<
          Pick<EditorHandle, 'focus' | 'isShellMode' | 'replaceTextRange'>
        >)
    | null
  >;
  expand: () => void;
  expandCollapsed?: boolean;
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

  const prHost = options.prHost;
  const prHostClient = prHost?.client ?? prHost?.workspace?.client;
  const prHostRefreshWorkspace = prHost?.refreshWorkspace;
  const prHostOnRefreshed = prHost?.onRefreshed;
  const prHostWorkspaces = prHost?.workspaces;
  const prHostWorkspaceCapabilities =
    prHost?.workspaceCapabilities ?? prHost?.workspace?.capabilities;
  const prHostConnectionCapabilities =
    prHost?.connectionCapabilities ?? connection.capabilities;
  const prHostConnectionWorkspaceCwd =
    prHost?.connectionWorkspaceCwd ?? connection.workspaceCwd;
  const prHostLockedWorkspaceCwd = prHost?.lockedWorkspaceCwd;
  const prHostFeatures =
    prHost?.features ??
    connection.capabilities?.features ??
    prHost?.workspace?.capabilities?.features;
  const prHostStandalone = Boolean(prHost?.standalone);
  const prHostCanSaveTemplate = Boolean(
    prHost?.canSaveTemplate && prHost?.setWorkspaceSetting,
  );
  const prHostSetWorkspaceSetting = prHost?.setWorkspaceSetting;
  const prHostReloadSettings = prHost?.reloadSettings;
  const summarySessionId = summary?.sessionId;
  const summaryWorkspaceCwd = summary?.workspaceCwd;
  const summaryIsArchived = summary?.isArchived === true;

  const derivedPrBindings = useMemo(() => {
    if (
      !prHostClient ||
      !prHostRefreshWorkspace ||
      !summarySessionId ||
      summarySessionId !== connection.sessionId
    ) {
      return undefined;
    }
    const scope = resolveHostSessionPrWorkspaceScope({
      sessionWorkspaceCwd: summaryWorkspaceCwd,
      workspaces: prHostWorkspaces,
      workspaceCapabilities: prHostWorkspaceCapabilities,
      connectionCapabilities: prHostConnectionCapabilities,
      connectionWorkspaceCwd: prHostConnectionWorkspaceCwd,
      lockedWorkspaceCwd: prHostLockedWorkspaceCwd,
    });
    const readOnly =
      summaryIsArchived ||
      prHostStandalone ||
      scope.kind === 'untrusted' ||
      scope.kind === 'unknown';
    const refreshWorkspace = async (cwd: string) => {
      try {
        await prHostRefreshWorkspace(cwd);
      } finally {
        prHostOnRefreshed?.();
      }
    };
    const onRefreshPr = readOnly
      ? undefined
      : createSessionPrRefreshAction(
          {
            scope,
            client: prHostClient,
            sessionPrRefreshEnabled:
              prHostFeatures?.includes(SESSION_PR_REFRESH_FEATURE) === true,
            standalone: prHostStandalone,
            refreshWorkspace,
          },
          summarySessionId,
        );
    const prActions = readOnly
      ? undefined
      : createSessionPrActions(
          {
            scope,
            client: prHostClient,
            sessionPrActionsEnabled:
              prHostFeatures?.includes(SESSION_PR_ACTIONS_FEATURE) === true,
            sessionPrMergeEnabled:
              prHostFeatures?.includes(SESSION_PR_MERGE_FEATURE) === true,
            sessionPrRetargetEnabled:
              prHostFeatures?.includes(SESSION_PR_RETARGET_FEATURE) === true,
            standalone: prHostStandalone,
            refreshWorkspace,
          },
          summarySessionId,
        );
    const directActionsHost: PrBarDirectActionsHostContext | undefined =
      readOnly
        ? undefined
        : {
            sessionId: summarySessionId,
            prActions,
            client: prHostClient.workspaceJsonRequest
              ? {
                  workspaceJsonRequest:
                    prHostClient.workspaceJsonRequest.bind(prHostClient),
                }
              : undefined,
            workspaceScope: scope,
            features: prHostFeatures,
            standalone: false,
            refreshPr: onRefreshPr,
            refreshWorkspace,
          };
    return {
      readOnly,
      onRefreshPr,
      prActions,
      directActionsHost,
    };
  }, [
    connection.sessionId,
    prHostClient,
    prHostConnectionCapabilities,
    prHostConnectionWorkspaceCwd,
    prHostFeatures,
    prHostLockedWorkspaceCwd,
    prHostOnRefreshed,
    prHostRefreshWorkspace,
    prHostStandalone,
    prHostWorkspaceCapabilities,
    prHostWorkspaces,
    summaryIsArchived,
    summarySessionId,
    summaryWorkspaceCwd,
  ]);

  const effectiveReadOnly =
    summaryIsArchived ||
    options.readOnly === true ||
    options.prOptions?.readOnly === true ||
    (options.readOnly === undefined && derivedPrBindings?.readOnly === true);
  const effectiveOnRefreshPr = effectiveReadOnly
    ? undefined
    : (options.onRefreshPr ??
      options.prOptions?.onRefreshPr ??
      derivedPrBindings?.onRefreshPr);
  const effectivePrActions = effectiveReadOnly
    ? undefined
    : (options.prActions ?? derivedPrBindings?.prActions);
  const effectiveDirectActionsHost = effectiveReadOnly
    ? undefined
    : (options.prOptions?.directActionsHost ??
      derivedPrBindings?.directActionsHost);

  const prActionTemplateSetting =
    workspaceSettingsState.status?.settings.find(
      (s) => s.key === PR_WATCH_ACTIONS_SETTING_KEY,
    ) ??
    options.qualifiedWorkspaceSettings?.settings.find(
      (s) => s.key === PR_WATCH_ACTIONS_SETTING_KEY,
    );
  const prActionTemplates = settings?.settings.find(
    (s) => s.key === PR_WATCH_ACTIONS_SETTING_KEY,
  )?.values.effective;
  const prActionTemplatesConfigured =
    extractPrActionTemplates(
      prActionTemplateSetting?.values.user ??
        prActionTemplateSetting?.values.effective ??
        prActionTemplates,
    ).size > 0;

  const derivedSavePrActionTemplate = useCallback(
    async (templateKey: string, template: string) => {
      if (!prHostSetWorkspaceSetting) return;
      const base = extractPrActionTemplates(
        prActionTemplateSetting?.values.user ??
          prActionTemplateSetting?.values.effective,
      );
      const nextMap = serializePrActionTemplates(base, [
        [templateKey, template],
      ]);
      await prHostSetWorkspaceSetting(
        'user',
        PR_WATCH_ACTIONS_SETTING_KEY,
        nextMap,
      );
      await prHostReloadSettings?.().catch(() => {});
    },
    [prActionTemplateSetting, prHostReloadSettings, prHostSetWorkspaceSetting],
  );
  const effectiveOnSaveTemplate = effectiveReadOnly
    ? undefined
    : (options.prOptions?.onSaveTemplate ??
      (prHostCanSaveTemplate ? derivedSavePrActionTemplate : undefined));

  const prOptionsTrusted =
    !prHost?.requireTrustedWorkspace ||
    isTrustedPrSuggestionWorkspace({
      activeWorkspaceCwd: options.workspaceCwd,
      lockedWorkspaceCwd: prHost.lockedWorkspaceCwd,
      lockedWorkspaceTrusted: prHost.lockedWorkspaceCapability?.trusted,
      workspaceCatalogAdvertised: Boolean(
        prHostWorkspaceCapabilities?.workspaces ||
          prHost.lockedWorkspaceCapability,
      ),
      workspaces: prHost.workspaces ?? [],
      fallbackWorkspaceCwd: prHostWorkspaceCapabilities?.workspaceCwd,
    });
  const prFillTracker = options.prFillTracker ?? prHost?.fillTracker;
  const expandCollapsed = options.expandCollapsed ?? prHost?.expandCollapsed;
  const derivedFillRecord =
    prFillTracker && !options.prOptions?.fillRecord
      ? (record: Parameters<PrSuggestionFillTracker['fill']>[1]): boolean => {
          const editor = editorRef.current;
          if (editor?.focus && editor.isShellMode) {
            return prFillTracker.fill(
              editor as PrSuggestionFillEditor,
              record,
              expandCollapsed ? () => flushSync(options.expand) : undefined,
            );
          }
          return options.prOptions?.fill(record.prompt) ?? false;
        }
      : options.prOptions?.fillRecord;

  const prOptionsWithBindings: PrSuggestionOptions | undefined =
    options.prOptions && prOptionsTrusted
      ? {
          ...options.prOptions,
          fillRecord: derivedFillRecord,
          readOnly: effectiveReadOnly,
          openPrLink:
            options.prOptions.openPrLink !== undefined
              ? options.prOptions.openPrLink
              : options.openPrLink !== undefined
                ? options.openPrLink
                : prHost?.openPrLink,
          onRefreshPr: effectiveOnRefreshPr,
          directActionsHost: effectiveDirectActionsHost,
          inboxSyncClient: prHostClient,
          inboxSyncWorkspaces:
            prHostWorkspaces ?? prHostWorkspaceCapabilities?.workspaces,
          actionTemplates:
            options.prOptions.actionTemplates !== undefined
              ? options.prOptions.actionTemplates
              : prActionTemplates,
          onSaveTemplate: effectiveOnSaveTemplate,
          requiresTemplateModeConfirmation: !prActionTemplatesConfigured,
          focusEditor: () => editorRef.current?.focus?.(),
          promptLanguage: options.prOptions.promptLanguage ?? promptLanguage,
          sessionTarget: options.prOptions.sessionTarget ?? {
            sessionId: connection.sessionId,
            workspaceCwd: options.workspaceCwd,
          },
        }
      : undefined;

  const quick = usePrSuggestions(
    connection.sessionId &&
      options.workspaceCwd &&
      summary?.sessionId === connection.sessionId &&
      summary.workspaceCwd === options.workspaceCwd
      ? summary
      : undefined,
    options.language,
    prOptionsWithBindings,
    Boolean(visible),
    (button) => setTrigger(button),
    prFillTracker,
    options.userIntervened,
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
      readOnly={effectiveReadOnly}
      onRefreshPr={effectiveOnRefreshPr}
      prActions={effectivePrActions}
      details={
        effectiveReadOnly
          ? undefined
          : quick?.bar
            ? quick.barDetails
            : quick?.details
      }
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
    prBar: quick?.recovery ?? quick?.bar,
    prDetails: quick?.details,
    prPrecompressStrip: quick?.precompressStrip,
    promptLanguage,
    hasStatusActions: items.length > 0,
  };
}
