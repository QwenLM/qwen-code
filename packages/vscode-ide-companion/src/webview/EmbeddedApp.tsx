/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import {
  WebShellWithProviders,
  QwenSubscriptionPanel,
  type ComposerToolbarAction,
  type TurnOutputOpenRequest,
  type WebShellApi,
  type WebShellComposerApi,
  type WebShellTheme,
} from '@qwen-code/web-shell';
import {
  DaemonClient,
  DaemonHttpError,
  findDaemonRewindUserBlock,
  isDaemonRewindUserBlock,
  type DaemonSessionSummary,
  type DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import {
  ChevronDown,
  FileText,
  LoaderCircle,
  Paperclip,
  Plus,
  X,
} from 'lucide-react';
import { useVSCode } from './hooks/useVSCode.js';
import { QwenOnboarding } from './components/QwenOnboarding.js';
import {
  normalizeTranscriptQuery,
  SessionHistoryDropdown,
} from './components/SessionHistoryDropdown.js';
import {
  createChromeStrings,
  readLanguage,
  type ChromeStrings,
} from './strings.js';
import { VSCODE_SESSION_SOURCE_TYPE } from './sessionSource.js';
import {
  findBlockByRowKey,
  findLastAssistantText,
  formatBlocksForCopyAll,
  getBlockCopyText,
} from './utils/copyTranscript.js';
import { resolveFileLinkFromAnchor } from './utils/fileLinks.js';
import { isDiscontinuedModel } from './utils/discontinuedModel.js';
import {
  DAEMON_PROXY_TRANSPORT,
  type DaemonTransportMode,
} from './daemonProxyProtocol.js';
import { createWebviewDaemonProxyFetch } from './utils/daemonProxyFetch.js';

const SESSION_SWITCH_TIMEOUT_MS = 15_000;
const SESSION_SWITCH_MIN_VISIBLE_MS = 120;
const TRANSCRIPT_LIST_SELECTOR = '[data-web-shell-message-list][tabindex]';
const CHAT_PANE_SELECTOR = '[data-web-shell-chat-pane]';

/** Longest an edit submit waits for the rewind to land in the transcript. */
const REWIND_APPLIED_TIMEOUT_MS = 2_000;

/**
 * Conversational user turns — the blocks a rewind indexes against.
 * `mid_turn_message_injected` renders as `role: 'system'`, so the web shell's
 * ordinal never numbers it; counting it here shifts every later index.
 */
function isEditableUserBlock(
  block: DaemonTranscriptBlock | undefined,
): boolean {
  return isDaemonRewindUserBlock(block);
}

function countEditableUserTurns(
  blocks: readonly DaemonTranscriptBlock[],
): number {
  return blocks.filter(isEditableUserBlock).length;
}

function waitForRewindApplied(
  getBlocks: () => readonly DaemonTranscriptBlock[],
  targetTurnIndex: number,
): Promise<boolean> {
  return new Promise((resolve) => {
    const deadline = Date.now() + REWIND_APPLIED_TIMEOUT_MS;
    const poll = () => {
      if (countEditableUserTurns(getBlocks()) <= targetTurnIndex) {
        resolve(true);
      } else if (Date.now() >= deadline) {
        resolve(false);
      } else {
        setTimeout(poll, 16);
      }
    };
    poll();
  });
}

const COMPOSER_TOOLBAR_ACTIONS = [
  'addMenu',
  'approvalMode',
  'workflowMode',
  'contextUsage',
  'model',
] as const satisfies readonly ComposerToolbarAction[];

const isVsCodeModelVisible = (model: { id: string }) =>
  !isDiscontinuedModel(model.id);

/** Host-only slash entries. Built per language so the menu is not half-English. */
function buildVsCodeSlashCommands(
  t: ChromeStrings,
  subscriptionEnabled: boolean,
) {
  return [
    {
      name: 'model',
      description: t('cmd.model.description'),
      completionLabel: t('cmd.model.label'),
      completionSection: t('cmd.section.model'),
      completionPriority: -110,
      autoSubmit: true,
    },
    {
      name: 'auth',
      description: t('cmd.auth.description'),
      completionSection: t('cmd.section.account'),
      completionPriority: -100,
      autoSubmit: true,
    },
    ...(subscriptionEnabled ? (['logout', 'upgrade'] as const) : []).map(
      (name) => ({
        name,
        description: t(`cmd.${name}.description`),
        completionSection: t('cmd.section.account'),
        completionPriority: -100,
        autoSubmit: true,
      }),
    ),
    {
      name: 'account',
      description: t('cmd.account.description'),
      source: 'custom-command',
      completionLabel: t('cmd.account.label'),
      completionSection: t('cmd.section.account'),
      completionPriority: -100,
      autoSubmit: true,
    },
    {
      name: 'export',
      description: t('cmd.export.description'),
      source: 'custom-command',
      completionSection: t('cmd.section.session'),
      completionPriority: -90,
      subcommands: ['html', 'md', 'json', 'jsonl'],
    },
  ];
}

const VSCODE_HIDDEN_SLASH_COMMANDS = [
  'theme',
  'language',
  'settings',
  'release',
  'schedule',
  'extensions',
  'workspace',
  'fork',
  'branch',
  'diff',
  'log',
  'prs',
  'new',
  'clear',
  'reset',
  'rename',
  'resume',
  'agents',
  'tasks',
] as const;

const ROOT_STYLE: CSSProperties = {
  display: 'flex',
  flex: '1 1 auto',
  width: '100%',
  height: '100%',
  minWidth: 0,
  minHeight: 0,
  overflow: 'hidden',
};

const VSCODE_THEME_STYLE = {
  '--font-sans':
    'var(--vscode-chat-font-family, var(--vscode-font-family, system-ui, sans-serif))',
  '--font-mono':
    'var(--vscode-editor-font-family, ui-monospace, SFMono-Regular, monospace)',
  '--background': 'var(--vscode-sideBar-background)',
  '--foreground': 'var(--vscode-foreground)',
  '--card': 'var(--vscode-editorWidget-background)',
  '--card-foreground': 'var(--vscode-editorWidget-foreground)',
  '--popover': 'var(--vscode-dropdown-background)',
  '--popover-foreground': 'var(--vscode-dropdown-foreground)',
  '--primary': 'var(--vscode-button-background)',
  '--primary-foreground': 'var(--vscode-button-foreground)',
  '--secondary': 'var(--vscode-input-background)',
  '--secondary-foreground': 'var(--vscode-descriptionForeground)',
  '--muted': 'var(--vscode-sideBarSectionHeader-background)',
  '--muted-foreground': 'var(--vscode-descriptionForeground)',
  '--accent': 'var(--vscode-list-hoverBackground)',
  '--accent-foreground': 'var(--vscode-list-hoverForeground)',
  '--border': 'var(--vscode-widget-border, var(--vscode-panel-border))',
  '--ring': 'var(--vscode-focusBorder)',
  '--destructive': 'var(--vscode-errorForeground)',
  '--error-border': 'var(--vscode-inputValidation-errorBorder)',
  '--chat-editor-bg-primary': 'var(--vscode-input-background)',
  '--chat-editor-bg-tertiary': 'var(--vscode-toolbar-hoverBackground)',
  '--chat-editor-border-color':
    'var(--vscode-input-border, var(--vscode-widget-border))',
  '--chat-editor-text-primary': 'var(--vscode-input-foreground)',
  '--chat-editor-text-secondary': 'var(--vscode-descriptionForeground)',
  '--chat-editor-text-dimmed': 'var(--vscode-input-placeholderForeground)',
  '--chat-editor-accent-color': 'var(--vscode-focusBorder)',
  '--agent-gray-200': 'var(--vscode-input-border, var(--vscode-widget-border))',
  '--agent-gray-500': 'var(--vscode-descriptionForeground)',
  '--success-color': 'var(--vscode-testing-iconPassed, #89d185)',
  '--warning-color': 'var(--vscode-editorWarning-foreground, #cca700)',
  '--error-color': 'var(--vscode-errorForeground, #f48771)',
  '--scrollbar-thumb': 'var(--vscode-scrollbarSlider-background)',
  '--scrollbar-thumb-hover': 'var(--vscode-scrollbarSlider-hoverBackground)',
  '--scrollbar-track': 'transparent',
} as CSSProperties;

const SHELL_STYLE: CSSProperties = {
  ...ROOT_STYLE,
  ...VSCODE_THEME_STYLE,
  height: '100%',
};

const STDERR_PRE_STYLE: CSSProperties = {
  margin: 0,
  padding: '8px 10px',
  maxHeight: 220,
  overflowY: 'auto',
  overflowX: 'auto',
  borderRadius: 4,
  border: '1px solid var(--vscode-panel-border)',
  background:
    'var(--vscode-textBlockQuote-background, var(--vscode-editor-background))',
  color: 'var(--vscode-foreground)',
  fontFamily:
    'var(--vscode-editor-font-family, ui-monospace, SFMono-Regular, monospace)',
  fontSize: 11,
  lineHeight: 1.45,
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-word',
  userSelect: 'text',
  boxSizing: 'border-box',
  width: '100%',
  textAlign: 'left',
};

const PRIMARY_ACTION_BUTTON_STYLE: CSSProperties = {
  flex: '0 0 auto',
  padding: '4px 10px',
  border: 0,
  borderRadius: 3,
  background: 'var(--vscode-button-background)',
  color: 'var(--vscode-button-foreground)',
  font: 'inherit',
  cursor: 'pointer',
};

const SECONDARY_ACTION_BUTTON_STYLE: CSSProperties = {
  flex: '0 0 auto',
  padding: '4px 10px',
  border: 0,
  borderRadius: 3,
  background: 'var(--vscode-button-secondaryBackground)',
  color: 'var(--vscode-button-secondaryForeground)',
  font: 'inherit',
  cursor: 'pointer',
};

const VSCODE_EMBEDDED_CSS = `
  @keyframes qwen-vscode-spin { to { transform: rotate(360deg); } }
  .qwen-vscode-header-button:hover,
  .qwen-vscode-header-button:focus-visible,
  .qwen-vscode-toolbar-button:hover,
  .qwen-vscode-toolbar-button:focus-visible {
    background: var(--vscode-toolbar-hoverBackground);
    outline: none;
  }
  .qwen-vscode-toolbar-start {
    display: inline-flex;
    min-width: 0;
    align-items: center;
    gap: 2px;
  }
  .qwen-vscode-active-file-label {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  @media (max-width: 380px) {
    .qwen-vscode-active-file {
      width: 28px !important;
      max-width: 28px !important;
      padding: 0 6px !important;
    }
    .qwen-vscode-active-file-label { display: none; }
  }
`;

function readTheme(): WebShellTheme {
  const kind = document.body.getAttribute('data-vscode-theme-kind') ?? '';
  return /light/i.test(kind) ? 'light' : 'dark';
}

interface RuntimeConfig {
  baseUrl: string;
  token?: string;
  daemonTransport?: DaemonTransportMode;
  clientId?: string;
  workspaceCwd?: string;
  subscriptionEnabled?: boolean;
  /**
   * The workspace path as VS Code spells it, sent only when it differs from
   * the canonical `workspaceCwd` (a symlinked folder). Every
   * `activeEditorChanged` payload carries a raw `uri.fsPath`, so relativizing
   * the active file has to accept either spelling.
   */
  editorWorkspaceCwd?: string;
  sessionId?: string;
  hostKind?: 'view' | 'panel';
}

function readRuntimeConfig(): RuntimeConfig | null {
  const baseUrl = document.body.dataset.qwenDaemonBaseUrl;
  if (!baseUrl) return null;
  return {
    baseUrl,
    token: document.body.dataset.qwenDaemonToken || undefined,
    clientId: document.body.dataset.qwenDaemonClientId || undefined,
    subscriptionEnabled:
      document.body.dataset.qwenSubscriptionEnabled === 'true',
    workspaceCwd: document.body.dataset.qwenWorkspaceCwd || undefined,
    sessionId: document.body.dataset.qwenSessionId || undefined,
    hostKind:
      document.body.dataset.qwenHostKind === 'panel'
        ? 'panel'
        : document.body.dataset.qwenHostKind === 'view'
          ? 'view'
          : undefined,
  };
}

interface ActiveFileContext {
  fileName: string;
  filePath: string;
  selection?: { startLine: number; endLine: number };
}

interface BootstrapErrorState {
  message: string;
  stderr?: string;
}

interface HostNotice {
  tone: 'info' | 'error';
  text: string;
  stderr?: string;
  showDaemonActions?: boolean;
  action?: { label: string; path: string };
}

interface AccountInfo {
  authType?: string | null;
  baseUrl?: string | null;
  envKey?: string | null;
  modelId?: string | null;
  error?: string;
}

interface InsightProgress {
  stage: string;
  progress: number;
  detail?: string;
}

interface EditingMessage {
  blockId?: string;
}

function isAutomaticApprovalMode(modeId: unknown): boolean {
  return modeId === 'auto-edit' || modeId === 'yolo';
}

interface PermissionDiffPreview {
  path: string;
  oldText: string;
  newText: string;
}

function permissionDiffPreview(
  block: Extract<DaemonTranscriptBlock, { kind: 'permission' }>,
): PermissionDiffPreview | undefined {
  const toolCall = block.toolCall;
  if (!toolCall || typeof toolCall !== 'object') return undefined;
  const content = (toolCall as { content?: unknown }).content;
  if (!Array.isArray(content)) return undefined;
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    const diff = item as Record<string, unknown>;
    if (
      diff.type === 'diff' &&
      typeof diff.path === 'string' &&
      (typeof diff.oldText === 'string' || typeof diff.newText === 'string')
    ) {
      return {
        path: diff.path,
        oldText: typeof diff.oldText === 'string' ? diff.oldText : '',
        newText: typeof diff.newText === 'string' ? diff.newText : '',
      };
    }
  }
  return undefined;
}

/**
 * The session-visibility contract the history list and the transcript search
 * share: drop child sessions, live voice threads, and non-chat catalog sources
 * so a content-search hit cannot surface a session the list deliberately hides.
 */
function isVisibleSession(session: DaemonSessionSummary): boolean {
  return (
    !session.parentSessionId &&
    // Live voice threads are ordinary 'default' sessions carrying a
    // sourceId built from LIVE_SESSION_SOURCE_PREFIX in packages/cli;
    // the literal is inlined since the CLI is not a bundle dependency.
    !(
      session.sourceType === 'default' &&
      session.sourceId?.startsWith('realtime_voice:')
    ) &&
    !['scheduled_task', 'side_task', 'channel', 'qwen-live'].includes(
      session.sourceType ?? '',
    )
  );
}

export function EmbeddedApp() {
  const vscode = useVSCode();
  const language = useMemo(readLanguage, []);
  const t = useMemo(() => createChromeStrings(language), [language]);
  const [theme, setTheme] = useState<WebShellTheme>(readTheme);
  const initialRuntime = useMemo(readRuntimeConfig, []);
  const [runtime, setRuntime] = useState(initialRuntime);
  const slashCommands = useMemo(
    () => buildVsCodeSlashCommands(t, runtime?.subscriptionEnabled === true),
    [t, runtime?.subscriptionEnabled],
  );

  const runtimeRef = useRef(runtime);
  runtimeRef.current = runtime;
  const [runtimeError, setRuntimeError] = useState<BootstrapErrorState>();
  const [authenticated, setAuthenticated] = useState<boolean | null>(null);
  const [signedOut, setSignedOut] = useState(false);
  const authStateRef = useRef({ authenticated, signedOut });
  authStateRef.current = { authenticated, signedOut };
  const [authConnecting, setAuthConnecting] = useState(false);
  const [authError, setAuthError] = useState<string>();
  const [subscriptionFlowId, setSubscriptionFlowId] = useState<string>();
  const subscriptionFlowRef = useRef<string | undefined>(undefined);
  subscriptionFlowRef.current = subscriptionFlowId;
  const subscriptionActivation = useRef<
    | {
        requestId: string;
        resolve: (modelId: string) => void;
        reject: (error: unknown) => void;
      }
    | undefined
  >(undefined);
  const [hostNotice, setHostNotice] = useState<HostNotice>();
  const [accountInfo, setAccountInfo] = useState<AccountInfo>();
  const [insightProgress, setInsightProgress] = useState<InsightProgress>();
  const [insightReportPath, setInsightReportPath] = useState<string>();
  const [activeFile, setActiveFile] = useState<ActiveFileContext>();
  const [includeActiveFile, setIncludeActiveFile] = useState(true);
  const [sessionTitle, setSessionTitle] = useState(() => t('session.new'));
  const [sessionHistoryOpen, setSessionHistoryOpen] = useState(false);
  const [sessionSearchQuery, setSessionSearchQuery] = useState('');
  const [sessions, setSessions] = useState<DaemonSessionSummary[]>([]);
  const [sessionCursor, setSessionCursor] = useState<string>();
  const [sessionListLoading, setSessionListLoading] = useState(false);
  const [sessionListError, setSessionListError] = useState<string>();
  const [sessionListNotice, setSessionListNotice] = useState<string>();
  const [sessionSearchError, setSessionSearchError] = useState<string>();
  const previousTranscriptQueryRef = useRef('');
  const [switchingSessionId, setSwitchingSessionId] = useState<string>();
  const [creatingSession, setCreatingSession] = useState(false);
  const [editingMessage, setEditingMessage] = useState<EditingMessage>();
  const latestSubmittedPromptRef = useRef<
    | {
        sessionId: string;
        prompt: string;
      }
    | undefined
  >(undefined);
  const sessionSwitchStartedAtRef = useRef(0);
  const sessionHistoryRequestRef = useRef(0);
  const sessionSwitchTimerRef = useRef<
    ReturnType<typeof setTimeout> | undefined
  >(undefined);
  const historyButtonRef = useRef<HTMLButtonElement>(null);
  const appRootRef = useRef<HTMLDivElement>(null);
  const shellRef = useRef<WebShellApi | null>(null);
  const [subscriptionDraft, setSubscriptionDraft] = useState<
    { modelId: string } | undefined
  >(undefined);
  const composerRef = useRef<WebShellComposerApi | null>(null);
  const currentModelIdRef = useRef<string | undefined>(undefined);
  const transcriptBlocksRef = useRef<readonly DaemonTranscriptBlock[]>([]);
  const openPermissionDiffsRef = useRef(new Map<string, string>());
  // The request whose host-owned diff the user closed without voting. While it
  // is set, the host does not reopen that diff and hands the edit preview back
  // to the web shell, which renders it inline (#10557).
  const dismissedPermissionDiffIdRef = useRef<string | undefined>(undefined);
  const [hostOwnsEditDiffPreview, setHostOwnsEditDiffPreview] = useState(true);
  const webShellPermissionRequestIdRef = useRef<string | undefined>(undefined);
  const focusedPermissionRequestIdRef = useRef<string | undefined>(undefined);
  const contextMenuRowKeyRef = useRef<string | null>(null);
  const [bootstrapGeneration, setBootstrapGeneration] = useState(0);
  const daemonBaseUrl = runtime?.baseUrl;
  const daemonToken = runtime?.token;
  const daemonTransport = runtime?.daemonTransport;
  const daemonProxy = useMemo(() => {
    // Re-create on each bootstrap so proxy mode (where baseUrl/token stay
    // constant) disposes stale requests and rebuilds DaemonWorkspaceProvider.
    if (daemonTransport !== DAEMON_PROXY_TRANSPORT || bootstrapGeneration < 0) {
      return null;
    }
    return createWebviewDaemonProxyFetch(vscode);
  }, [daemonTransport, bootstrapGeneration, vscode]);
  useEffect(() => {
    daemonProxy?.attach();
    return () => daemonProxy?.dispose();
  }, [daemonProxy]);
  const daemonFetch = daemonProxy?.fetch;
  const daemonClient = useMemo(
    () =>
      daemonBaseUrl
        ? new DaemonClient({
            baseUrl: daemonBaseUrl,
            token: daemonToken,
            ...(daemonFetch ? { fetch: daemonFetch } : {}),
            subscriptionPaywallScene: 'plugin',
          })
        : null,
    [daemonBaseUrl, daemonToken, daemonFetch],
  );

  const authRequest = useRef<AbortController | null>(null);
  const subscriptionTransport = useMemo(
    () =>
      daemonClient && {
        getSubscriptionConfig:
          daemonClient.getSubscriptionConfig.bind(daemonClient),
        startSubscriptionLogin:
          daemonClient.startSubscriptionLogin.bind(daemonClient),
        getSubscriptionLogin:
          daemonClient.getSubscriptionLogin.bind(daemonClient),
        cancelSubscriptionLogin:
          daemonClient.cancelSubscriptionLogin.bind(daemonClient),
        getSubscriptionUserInfo:
          daemonClient.getSubscriptionUserInfo.bind(daemonClient),
        signOutSubscription:
          daemonClient.signOutSubscription.bind(daemonClient),
      },
    [daemonClient],
  );
  useEffect(() => {
    setAuthConnecting(false);
    setSignedOut(false);
    setSubscriptionFlowId(undefined);
    setSubscriptionDraft(undefined);
    return () => {
      authRequest.current?.abort();
      subscriptionActivation.current?.reject(
        new DOMException('Cancelled', 'AbortError'),
      );
      subscriptionActivation.current = undefined;
      const flowId = subscriptionFlowRef.current;
      if (flowId)
        vscode.postMessage({
          type: 'qwenSubscriptionCancel',
          data: { flowId },
        });
    };
  }, [daemonClient, runtime?.workspaceCwd, vscode]);

  const openAuthentication = async () => {
    if (authRequest.current && !authRequest.current.signal.aborted) return;
    const request = new AbortController();
    authRequest.current = request;
    setAuthConnecting(true);
    setAuthError(undefined);
    setHostNotice((notice) =>
      notice?.text === t('auth.failed') ? undefined : notice,
    );
    try {
      const config = await daemonClient?.getSubscriptionConfig({
        signal: request.signal,
      });
      if (request.signal.aborted) return;
      vscode.postMessage({
        type: 'auth',
        data: { subscriptionEnabled: config?.enabled === true },
      });
    } catch {
      if (!request.signal.aborted) {
        setAuthConnecting(false);
        setAuthError(t('auth.failed'));
        setHostNotice({ tone: 'error', text: t('auth.failed') });
      }
    } finally {
      if (authRequest.current === request) authRequest.current = null;
    }
  };

  const activateSubscription = (signal: AbortSignal) =>
    new Promise<string>((resolve, reject) => {
      signal.throwIfAborted();
      if (subscriptionActivation.current)
        throw new Error('Subscription activation is already running.');
      const flowId = subscriptionFlowRef.current;
      if (!flowId) throw new DOMException('Cancelled', 'AbortError');
      const requestId = crypto.randomUUID();
      const cancel = () => {
        if (subscriptionActivation.current?.requestId === requestId) {
          subscriptionActivation.current = undefined;
          vscode.postMessage({
            type: 'qwenSubscriptionCancel',
            data: { flowId },
          });
        }
        reject(signal.reason);
      };
      subscriptionActivation.current = {
        requestId,
        resolve: (modelId) => {
          signal.removeEventListener('abort', cancel);
          resolve(modelId);
        },
        reject: (error) => {
          signal.removeEventListener('abort', cancel);
          reject(error);
        },
      };
      signal.addEventListener('abort', cancel, { once: true });
      vscode.postMessage({
        type: 'qwenSubscriptionActivate',
        data: { flowId, requestId },
      });
    });

  const clearInsight = useCallback(() => {
    setInsightProgress(undefined);
    setInsightReportPath(undefined);
  }, []);

  const cancelMessageEditing = useCallback(() => {
    setEditingMessage(undefined);
    composerRef.current?.clear({ text: true, tags: true });
    composerRef.current?.focus?.();
  }, []);

  useEffect(
    () => () => {
      if (sessionSwitchTimerRef.current) {
        clearTimeout(sessionSwitchTimerRef.current);
      }
    },
    [],
  );

  // Web Shell reports each distinct connection error value only once, so a
  // new identity here (e.g. when `t` is rebuilt on a language switch) re-runs
  // its notification effect without re-delivering a persisted error.
  const handleShellError = useCallback(
    (error: Error) => {
      clearInsight();
      setEditingMessage(undefined);
      setSwitchingSessionId(undefined);
      setCreatingSession(false);
      setHostNotice({
        tone: 'error',
        text: error.message || t('session.loadError'),
      });
    },
    [clearInsight, t],
  );

  // A retriable connection failure can leave a session switch pending
  // forever — neither settling into the exact session id nor erroring — and
  // the blocking overlay would lock the panel until a reload. Bound it the
  // way the pre-cutover host did.
  useEffect(() => {
    if (!switchingSessionId && !creatingSession) return;
    const timer = setTimeout(() => {
      setSwitchingSessionId(undefined);
      setCreatingSession(false);
      setHostNotice({ tone: 'error', text: t('session.switchTimeout') });
    }, SESSION_SWITCH_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [switchingSessionId, creatingSession, t]);

  const loadSessionHistory = useCallback(
    async (cursor?: string) => {
      if (!daemonClient || !runtime?.workspaceCwd || sessionListLoading) {
        return;
      }
      const requestId = ++sessionHistoryRequestRef.current;
      setSessionListLoading(true);
      setSessionListError(undefined);
      setSessionListNotice(undefined);
      try {
        const page = await daemonClient
          .workspaceByCwd(runtime.workspaceCwd)
          .listWorkspaceSessionsPage({
            pageSize: 20,
            cursor,
            archiveState: 'active',
            view: 'organized',
            group: 'all',
          });
        const pageSessions = (
          Array.isArray(page.sessions) ? page.sessions : []
        ).filter(isVisibleSession);
        if (requestId !== sessionHistoryRequestRef.current) return;
        setSessions((current) => {
          const merged = new Map(
            (cursor ? current : []).map((session) => [
              session.sessionId,
              session,
            ]),
          );
          for (const session of pageSessions) {
            merged.set(session.sessionId, session);
          }
          if (
            runtime.sessionId &&
            !merged.has(runtime.sessionId) &&
            runtime.workspaceCwd
          ) {
            merged.set(runtime.sessionId, {
              sessionId: runtime.sessionId,
              workspaceCwd: runtime.workspaceCwd,
              displayName: sessionTitle || undefined,
            });
          }
          return Array.from(merged.values());
        });
        setSessionCursor(page.nextCursor);
        setSessionListNotice(
          page.truncated ? t('session.historyIncomplete') : undefined,
        );
      } catch (error) {
        if (requestId !== sessionHistoryRequestRef.current) return;
        setSessionListError(
          error instanceof Error ? error.message : t('session.loadFailed'),
        );
      } finally {
        if (requestId === sessionHistoryRequestRef.current) {
          setSessionListLoading(false);
        }
      }
    },
    [
      daemonClient,
      runtime?.sessionId,
      runtime?.workspaceCwd,
      sessionListLoading,
      sessionTitle,
      t,
    ],
  );

  const searchSessionTranscripts = useCallback(
    async (query: string, signal: AbortSignal) => {
      if (!daemonClient || !runtime?.workspaceCwd) {
        return [];
      }
      try {
        const result = await daemonClient.searchWorkspaceSessions(
          runtime.workspaceCwd,
          query,
          { maxResults: 50, signal },
        );
        if (signal.aborted) {
          // The query changed mid-flight; a superseded success must not clear
          // the newer search's error.
          return [];
        }
        setSessionSearchError(undefined);
        return result.results.filter((match) =>
          isVisibleSession(match.session),
        );
      } catch (error) {
        if (signal.aborted) {
          // The query changed mid-flight; the abort is not a search failure.
          return [];
        }
        // A daemon too old for the content-search route answers 404 (501 for an
        // unimplemented route) — a supported legacy configuration, so degrade to
        // display-name search. Anything else (auth, network, a failing scanner)
        // is surfaced through the history error slot so a dead search never
        // masquerades as "no matches".
        if (
          error instanceof DaemonHttpError &&
          (error.status === 404 || error.status === 501)
        ) {
          setSessionSearchError(undefined);
          return [];
        }
        console.error('Failed to search session content', error);
        setSessionSearchError(t('session.searchFailed'));
        return [];
      }
    },
    [daemonClient, runtime?.workspaceCwd, t],
  );

  const openSessionHistory = useCallback(() => {
    setSessionHistoryOpen(true);
    setSessionSearchQuery('');
    setSessionSearchError(undefined);
    previousTranscriptQueryRef.current = '';
    void loadSessionHistory();
  }, [loadSessionHistory]);

  const closeSessionHistory = useCallback(() => {
    setSessionHistoryOpen(false);
    historyButtonRef.current?.focus();
  }, []);

  const openReviewDiff = useCallback(
    (request: TurnOutputOpenRequest) => {
      if (request.kind !== 'review' || request.changes.length === 0) return;
      vscode.postMessage({
        type: 'openDiffList',
        data: {
          selectedPath: request.selectedPath,
          changes: request.changes.map((change) => ({
            path: change.path,
            additions: change.additions,
            deletions: change.deletions,
            diffs: change.diffs,
          })),
        },
      });
    },
    [vscode],
  );

  const closeOpenPermissionDiffs = useCallback(() => {
    for (const [requestId, path] of openPermissionDiffsRef.current) {
      vscode.postMessage({ type: 'closeDiff', data: { path, requestId } });
    }
    openPermissionDiffsRef.current.clear();
    dismissedPermissionDiffIdRef.current = undefined;
    setHostOwnsEditDiffPreview(true);
    if (webShellPermissionRequestIdRef.current) {
      webShellPermissionRequestIdRef.current = undefined;
      vscode.postMessage({
        type: 'webShellPermissionState',
        data: { pending: false },
      });
    }
  }, [vscode]);

  const updateTranscript = useCallback(
    (blocks: readonly DaemonTranscriptBlock[]) => {
      transcriptBlocksRef.current = blocks;
      const pendingIds = new Set<string>();
      const pendingPermission = blocks.find(
        (block) => block.kind === 'permission' && !block.resolved,
      );
      const permissionToFocus =
        pendingPermission?.kind === 'permission'
          ? pendingPermission.requestId
          : undefined;
      if (pendingPermission?.kind === 'permission') {
        const diff = permissionDiffPreview(pendingPermission);
        if (diff) {
          const { path, oldText, newText } = diff;
          pendingIds.add(pendingPermission.requestId);
          if (
            !openPermissionDiffsRef.current.has(pendingPermission.requestId) &&
            dismissedPermissionDiffIdRef.current !== pendingPermission.requestId
          ) {
            openPermissionDiffsRef.current.set(
              pendingPermission.requestId,
              path,
            );
            vscode.postMessage({
              type: 'openDiff',
              data: {
                path,
                oldText,
                newText,
                source: 'web-shell',
                requestId: pendingPermission.requestId,
              },
            });
          }
        }
      }
      for (const [requestId, path] of openPermissionDiffsRef.current) {
        if (pendingIds.has(requestId)) continue;
        openPermissionDiffsRef.current.delete(requestId);
        vscode.postMessage({
          type: 'closeDiff',
          data: { path, requestId },
        });
      }
      if (
        dismissedPermissionDiffIdRef.current !== undefined &&
        dismissedPermissionDiffIdRef.current !== permissionToFocus
      ) {
        dismissedPermissionDiffIdRef.current = undefined;
        setHostOwnsEditDiffPreview(true);
      }
      const pendingDiffRequestId = pendingIds.values().next().value as
        | string
        | undefined;
      if (webShellPermissionRequestIdRef.current !== pendingDiffRequestId) {
        webShellPermissionRequestIdRef.current = pendingDiffRequestId;
        vscode.postMessage({
          type: 'webShellPermissionState',
          data: pendingDiffRequestId
            ? { pending: true, requestId: pendingDiffRequestId }
            : { pending: false },
        });
      }
      if (
        permissionToFocus &&
        focusedPermissionRequestIdRef.current !== permissionToFocus
      ) {
        focusedPermissionRequestIdRef.current = permissionToFocus;
        window.requestAnimationFrame(() => {
          const option = document.querySelector<HTMLButtonElement>(
            '[data-web-shell-permission-panel] [data-web-shell-permission-option][tabindex="0"]',
          );
          option?.focus();
        });
      }
    },
    [vscode],
  );

  useEffect(
    () => () => {
      closeOpenPermissionDiffs();
    },
    [closeOpenPermissionDiffs],
  );

  useEffect(() => {
    const openWorkspaceFile = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      const anchor = target?.closest('a');
      if (!(anchor instanceof HTMLAnchorElement)) return;
      const filePath = resolveFileLinkFromAnchor(anchor);
      if (!filePath) return;
      event.preventDefault();
      event.stopPropagation();
      vscode.postMessage({ type: 'openFile', data: { path: filePath } });
    };
    document.addEventListener('click', openWorkspaceFile, true);
    return () => document.removeEventListener('click', openWorkspaceFile, true);
  }, [vscode]);

  useEffect(() => {
    const trackContextMenu = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      contextMenuRowKeyRef.current =
        target
          ?.closest('[data-message-row-key]')
          ?.getAttribute('data-message-row-key') ?? null;
      vscode.postMessage({ type: 'contextMenuTriggered', data: {} });
    };
    document.addEventListener('contextmenu', trackContextMenu, true);
    return () =>
      document.removeEventListener('contextmenu', trackContextMenu, true);
  }, [vscode]);

  // VS Code 1.143's webview guest script refocuses the webview's last
  // focused element right before running a clipboard execCommand (Ctrl+C,
  // context-menu Copy). The last focused element here is the composer's
  // contenteditable, and focusing an editable collapses the document text
  // selection, so the copy runs on an empty selection and lands nothing in
  // the clipboard. Prefer focusing the scrollable transcript container when
  // the pointer presses inside it (falling back to the app root outside it):
  // both are non-editable divs that preserve the selection and keep
  // activeElement off <body> so the guest script skips the refocus, while
  // keeping keyboard scroll focus on the scroller itself.
  useEffect(() => {
    const keepSelectionFocus = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      if (
        target.closest(
          'button, a, input, textarea, select, [contenteditable="true"], [role="button"]',
        )
      ) {
        return;
      }
      const focusTarget =
        target.closest<HTMLElement>(TRANSCRIPT_LIST_SELECTOR) ??
        appRootRef.current;
      focusTarget?.focus({ preventScroll: true });
    };
    document.addEventListener('pointerdown', keepSelectionFocus, true);
    return () =>
      document.removeEventListener('pointerdown', keepSelectionFocus, true);
  }, []);

  // When keyboard focus lands on an outer non-scrollable container (e.g. the
  // app root, chat pane wrapper, or body after clicking chrome whitespace or
  // scrolling with the wheel), route bare vertical scroll keys to the
  // transcript scroller and hand focus to it for subsequent native scrolling.
  useEffect(() => {
    const scrollTranscriptFromOuterFocus = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
      ) {
        return;
      }
      if (
        event.key !== 'ArrowUp' &&
        event.key !== 'ArrowDown' &&
        event.key !== 'PageUp' &&
        event.key !== 'PageDown'
      ) {
        return;
      }
      const appRoot = appRootRef.current;
      if (!appRoot) return;

      const active = document.activeElement;
      if (
        active instanceof Element &&
        active.closest(TRANSCRIPT_LIST_SELECTOR)
      ) {
        return;
      }
      const activePane =
        active instanceof HTMLElement &&
        appRoot.contains(active) &&
        active.matches(CHAT_PANE_SELECTOR)
          ? active
          : null;
      const isStrandedOuterFocus =
        active === null ||
        active === document.body ||
        active === document.documentElement ||
        active === appRoot ||
        activePane !== null;
      if (!isStrandedOuterFocus) return;

      const searchRoot =
        activePane?.querySelector<HTMLElement>(
          `${CHAT_PANE_SELECTOR}[data-pane-active]`,
        ) ??
        activePane ??
        appRoot.querySelector<HTMLElement>(
          `${CHAT_PANE_SELECTOR}[data-pane-active]`,
        ) ??
        appRoot;
      const list = searchRoot.querySelector<HTMLElement>(
        TRANSCRIPT_LIST_SELECTOR,
      );
      if (!list || list.scrollHeight <= list.clientHeight) return;

      if (
        document.querySelector(
          '[aria-modal="true"], [role="menu"], [role="listbox"], [data-slot="dialog-content"][data-state="open"], [data-slot="alert-dialog-content"][data-state="open"], [data-slot="drawer-content"][data-state="open"], [data-slot="popover-content"][data-state="open"], [data-slot="dropdown-menu-content"][data-state="open"]',
        )
      ) {
        return;
      }

      event.preventDefault();
      const lineStep = 40;
      const pageStep = Math.max(lineStep, list.clientHeight - lineStep);
      const delta =
        event.key === 'ArrowUp'
          ? -lineStep
          : event.key === 'ArrowDown'
            ? lineStep
            : event.key === 'PageUp'
              ? -pageStep
              : pageStep;
      list.focus({ preventScroll: true });
      const maxScrollTop = Math.max(0, list.scrollHeight - list.clientHeight);
      list.scrollTop = Math.max(
        0,
        Math.min(maxScrollTop, list.scrollTop + delta),
      );
    };
    window.addEventListener('keydown', scrollTranscriptFromOuterFocus);
    return () =>
      window.removeEventListener('keydown', scrollTranscriptFromOuterFocus);
  }, []);

  useEffect(() => {
    const handleCopyCommand = (event: MessageEvent) => {
      const message = event.data as {
        type?: string;
        data?: { action?: string };
      };
      if (message.type !== 'copyCommand') return;

      const blocks = transcriptBlocksRef.current;
      let text: string | null = null;
      if (message.data?.action === 'copyMessage') {
        const block = findBlockByRowKey(blocks, contextMenuRowKeyRef.current);
        text = block ? getBlockCopyText(block) : null;
      } else if (message.data?.action === 'copyAllMessages') {
        text = formatBlocksForCopyAll(blocks);
      } else if (message.data?.action === 'copyLastReply') {
        text = findLastAssistantText(blocks);
      }
      if (text) {
        vscode.postMessage({ type: 'copyToClipboard', data: { text } });
      }
    };
    window.addEventListener('message', handleCopyCommand);
    return () => window.removeEventListener('message', handleCopyCommand);
  }, [vscode]);

  useEffect(() => {
    const observer = new MutationObserver(() => setTheme(readTheme()));
    observer.observe(document.body, {
      attributes: true,
      attributeFilter: ['data-vscode-theme-kind', 'class'],
    });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!accountInfo) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setAccountInfo(undefined);
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [accountInfo]);

  useEffect(() => {
    const receiveBootstrap = (event: MessageEvent) => {
      const message = event.data as {
        type?: string;
        data?: Record<string, unknown> | ReturnType<typeof readRuntimeConfig>;
      };
      const subscriptionData = message.data as
        | Record<string, unknown>
        | undefined;
      if (
        message.type === 'webShellBootstrap' &&
        typeof message.data?.baseUrl === 'string'
      ) {
        const nextRuntime = message.data as NonNullable<
          ReturnType<typeof readRuntimeConfig>
        >;
        sessionHistoryRequestRef.current++;
        setSessionHistoryOpen(false);
        setSessions([]);
        setSessionCursor(undefined);
        setSessionListLoading(false);
        setSessionListError(undefined);
        setSessionListNotice(undefined);
        setRuntimeError(undefined);
        setHostNotice(undefined);
        setBootstrapGeneration((current) => current + 1);
        setRuntime(nextRuntime);
      } else if (message.type === 'webShellBootstrapError') {
        const errorData = message.data as {
          message?: unknown;
          reason?: unknown;
          stderr?: unknown;
        } | null;
        const text =
          errorData?.reason === 'daemonPreAuthHostGate'
            ? t('boot.preAuthHostGate')
            : typeof errorData?.message === 'string' && errorData.message.trim()
              ? errorData.message
              : t('boot.failed');
        const stderr =
          typeof errorData?.stderr === 'string' && errorData.stderr.trim()
            ? errorData.stderr
            : undefined;
        setRuntimeError({ message: text, ...(stderr ? { stderr } : {}) });
        // Before bootstrap this renders as the full-panel startup state. After
        // it, `runtime` is set and that branch is gone, so the same failure
        // would be invisible — show it over the transcript instead.
        if (runtimeRef.current) {
          setHostNotice({
            tone: 'error',
            text,
            ...(stderr ? { stderr } : {}),
            showDaemonActions: true,
          });
        }
      } else if (message.type === 'permissionDiffClosed') {
        const requestId = (message.data as { requestId?: unknown } | null)
          ?.requestId;
        // Same source gate as the decision handler below: MCP apps and artifact
        // previews run in scriptable sandboxed iframes inside this webview and
        // can postMessage here. This is not a vote, but it does flip who owns
        // the edit preview, so only the preload parent frame may send it.
        if (typeof requestId === 'string' && event.source === window.parent) {
          openPermissionDiffsRef.current.delete(requestId);
          if (webShellPermissionRequestIdRef.current === requestId) {
            dismissedPermissionDiffIdRef.current = requestId;
            setHostOwnsEditDiffPreview(false);
          }
        }
      } else if (message.type === 'webShellPermissionDecision') {
        const decisionData = message.data as {
          decision?: unknown;
          requestId?: unknown;
        } | null;
        const decision = decisionData?.decision;
        const requestId = decisionData?.requestId;
        const isHostDecision =
          event.source === window.parent &&
          requestId === webShellPermissionRequestIdRef.current;
        if (
          (decision === 'allow' || decision === 'reject') &&
          typeof requestId === 'string' &&
          isHostDecision
        ) {
          const response = shellRef.current?.respondToPendingPermission?.(
            requestId,
            decision,
          );
          if (!response) {
            // The shell is not mounted yet, so the vote would die without a
            // rejection for `.catch` to see.
            if (runtimeRef.current) {
              setHostNotice({
                tone: 'info',
                text: t('permission.voteNotApplied'),
              });
            }
          } else {
            void response
              .then((handled) => {
                // A resolved `false` drops the vote as silently as a
                // rejection would — e.g. while catching up after a session
                // switch — but it is also the normal result when the
                // approval was resolved elsewhere one tick earlier. Notify
                // without the hard-error state reset of `handleShellError`.
                if (!handled) {
                  setHostNotice({
                    tone: 'info',
                    text: t('permission.voteNotApplied'),
                  });
                }
              })
              .catch(handleShellError);
          }
        }
      } else if (message.type === 'error') {
        const text = (message.data as { message?: unknown } | null)?.message;
        if (typeof text === 'string') setHostNotice({ tone: 'error', text });
      } else if (
        message.type === 'qwenSubscriptionAuth' &&
        typeof subscriptionData?.flowId === 'string'
      ) {
        setAuthError(undefined);
        setAuthConnecting(false);
        setSubscriptionFlowId(subscriptionData.flowId);
      } else if (
        message.type === 'qwenSubscriptionClosed' &&
        subscriptionData?.flowId === subscriptionFlowRef.current
      ) {
        setSubscriptionFlowId(undefined);
        subscriptionActivation.current?.reject(
          new DOMException('Cancelled', 'AbortError'),
        );
        subscriptionActivation.current = undefined;
      } else if (
        message.type === 'qwenSubscriptionActivationResult' &&
        subscriptionData?.flowId === subscriptionFlowRef.current
      ) {
        const pending = subscriptionActivation.current;
        if (pending && pending.requestId === subscriptionData?.requestId) {
          subscriptionActivation.current = undefined;
          if (subscriptionData?.error) {
            pending.reject(
              Object.assign(new Error('Subscription activation failed.'), {
                body: subscriptionData.body,
              }),
            );
          } else if (typeof subscriptionData.modelId === 'string') {
            if (subscriptionData.draft === true) {
              setSubscriptionDraft({ modelId: subscriptionData.modelId });
            }
            pending.resolve(subscriptionData.modelId);
          } else {
            pending.reject(
              new Error('Subscription activation did not return a model.'),
            );
          }
        }
      } else if (message.type === 'accountInfo' && message.data) {
        setAccountInfo(message.data as AccountInfo);
      } else if (message.type === 'authState') {
        const state = (message.data as { authenticated?: unknown } | null)
          ?.authenticated;
        setAuthenticated(typeof state === 'boolean' ? state : null);
        if (state === false) {
          setAuthConnecting(false);
          clearInsight();
        } else if (state === true) {
          setSignedOut(false);
          setAuthConnecting(false);
          setAuthError(undefined);
        }
      } else if (message.type === 'authSignedOut') {
        setAuthenticated(false);
        setSignedOut(true);
        setAuthConnecting(false);
        setAuthError(undefined);
        setSubscriptionFlowId(undefined);
        setHostNotice(undefined);
        setSubscriptionDraft(undefined);
        void shellRef.current?.refreshModels().catch((error: unknown) => {
          console.error('Unable to refresh models after sign-out', error);
        });
        clearInsight();
      } else if (
        message.type === 'authSuccess' ||
        message.type === 'agentConnected'
      ) {
        setAuthenticated(true);
        setSignedOut(false);
        setAuthConnecting(false);
        setAuthError(undefined);
        if (message.type === 'authSuccess') {
          if (subscriptionData?.chatProviderConfigured === true) {
            setSubscriptionDraft(undefined);
          }
          void shellRef.current?.refreshModels().catch((error: unknown) => {
            console.error('Unable to refresh models after sign-in', error);
          });
          setHostNotice({
            tone: 'info',
            text:
              typeof subscriptionData?.['message'] === 'string'
                ? subscriptionData['message']
                : t('auth.signedIn'),
          });
        }
      } else if (message.type === 'authCancelled') {
        // A cancelled auth flow must not hide an already-authenticated
        // session behind the onboarding screen; only an unknown auth state
        // settles to unauthenticated here.
        setAuthenticated((current) => current ?? false);
        setAuthConnecting(false);
        setAuthError(undefined);
        clearInsight();
      } else if (
        message.type === 'authError' ||
        message.type === 'agentConnectionError'
      ) {
        const data = message.data as {
          message?: unknown;
          error?: unknown;
        } | null;
        const text =
          typeof data?.message === 'string'
            ? data.message
            : typeof data?.error === 'string'
              ? data.error
              : t('auth.failed');
        if (
          message.type === 'authError' &&
          (authStateRef.current.authenticated === true ||
            authStateRef.current.signedOut)
        ) {
          setHostNotice({ tone: 'error', text });
        } else {
          setAuthenticated(false);
          setSignedOut(false);
        }
        setAuthConnecting(false);
        setAuthError(text);
        clearInsight();
      } else if (message.type === 'insightProgress' && message.data) {
        const data = message.data as {
          stage?: unknown;
          progress?: unknown;
          detail?: unknown;
        };
        if (
          typeof data.stage === 'string' &&
          typeof data.progress === 'number'
        ) {
          setInsightReportPath(undefined);
          setInsightProgress({
            stage: data.stage,
            progress: data.progress,
            detail: typeof data.detail === 'string' ? data.detail : undefined,
          });
        }
      } else if (message.type === 'insightProgressCleared') {
        clearInsight();
      } else if (message.type === 'insightReportReady') {
        const path = (message.data as { path?: unknown } | null)?.path;
        setInsightProgress(undefined);
        setInsightReportPath(typeof path === 'string' ? path : undefined);
      } else if (message.type === 'message' && message.data) {
        const data = message.data as {
          content?: unknown;
          localOnly?: unknown;
        };
        if (data.localOnly && typeof data.content === 'string') {
          setHostNotice({ tone: 'info', text: data.content });
        }
      } else if (message.type === 'exportCompleted' && message.data) {
        const data = message.data as {
          format?: unknown;
          filename?: unknown;
          filePath?: unknown;
        };
        if (
          typeof data.format === 'string' &&
          typeof data.filename === 'string' &&
          typeof data.filePath === 'string'
        ) {
          setHostNotice({
            tone: 'info',
            text: `Session exported to ${data.format}: ${data.filename}`,
            action: { label: 'Open', path: data.filePath },
          });
        }
      } else if (message.type === 'activeEditorChanged') {
        const data = message.data as {
          fileName?: unknown;
          filePath?: unknown;
          selection?: ActiveFileContext['selection'];
        };
        if (
          typeof data.fileName === 'string' &&
          typeof data.filePath === 'string'
        ) {
          setActiveFile({
            fileName: data.fileName,
            filePath: data.filePath,
            selection: data.selection,
          });
        } else {
          setActiveFile(undefined);
        }
      } else if (
        message.type === 'modeChanged' ||
        message.type === 'modeInfo'
      ) {
        const modeData = message.data as {
          modeId?: unknown;
          currentModeId?: unknown;
        } | null;
        const modeId = modeData?.modeId ?? modeData?.currentModeId;
        if (isAutomaticApprovalMode(modeId)) {
          closeOpenPermissionDiffs();
        } else {
          updateTranscript(transcriptBlocksRef.current);
        }
      } else if (message.type === 'fileAttached') {
        const data = message.data as {
          id?: unknown;
          name?: unknown;
          value?: unknown;
        };
        if (typeof data.name === 'string' && typeof data.value === 'string') {
          composerRef.current?.addTags([
            {
              id:
                typeof data.id === 'string'
                  ? data.id
                  : `vscode-file:${data.value}`,
              kind: 'file',
              label: data.name,
              value: data.value,
              metadata: { path: data.value },
              serialized: `@${data.value}`,
            },
          ]);
          composerRef.current?.focus?.();
        }
      }
    };
    window.addEventListener('message', receiveBootstrap);
    vscode.postMessage({ type: 'webShellReady', data: {} });
    return () => window.removeEventListener('message', receiveBootstrap);
  }, [
    clearInsight,
    closeOpenPermissionDiffs,
    handleShellError,
    t,
    updateTranscript,
    vscode,
  ]);

  const retryBootstrap = useCallback(() => {
    setRuntime(null);
    setRuntimeError(undefined);
    setHostNotice(undefined);
    vscode.postMessage({ type: 'webShellReady', data: {} });
  }, [vscode]);

  const showOutputLogs = useCallback(() => {
    vscode.postMessage({ type: 'webShellShowOutput', data: {} });
  }, [vscode]);

  const sessionTransitionLabel = creatingSession
    ? t('session.creating')
    : switchingSessionId
      ? t('session.switching')
      : undefined;

  if (!runtime) {
    if (runtimeError) {
      return (
        <div
          role="alert"
          style={{
            display: 'flex',
            flex: '1 1 auto',
            minWidth: 0,
            minHeight: 0,
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 16,
            overflowY: 'auto',
            boxSizing: 'border-box',
            color: 'var(--vscode-foreground)',
            fontSize: 13,
          }}
        >
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 12,
              width: '100%',
              maxWidth: 640,
              minWidth: 0,
            }}
          >
            <div
              style={{
                color: 'var(--vscode-errorForeground)',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                lineHeight: 1.45,
              }}
            >
              {runtimeError.message}
            </div>
            {runtimeError.stderr && (
              <pre
                data-testid="bootstrap-error-stderr"
                style={STDERR_PRE_STYLE}
              >
                {runtimeError.stderr}
              </pre>
            )}
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              <button
                type="button"
                onClick={retryBootstrap}
                style={PRIMARY_ACTION_BUTTON_STYLE}
              >
                {t('boot.retry')}
              </button>
              <button
                type="button"
                onClick={showOutputLogs}
                style={SECONDARY_ACTION_BUTTON_STYLE}
              >
                {t('boot.viewLogs')}
              </button>
            </div>
          </div>
        </div>
      );
    }

    return (
      <div
        role="status"
        style={{
          display: 'flex',
          flex: '1 1 auto',
          minWidth: 0,
          minHeight: 0,
          alignItems: 'center',
          justifyContent: 'center',
          gap: 8,
          color: 'var(--vscode-descriptionForeground)',
        }}
      >
        <style>
          {'@keyframes qwen-vscode-spin{to{transform:rotate(360deg)}}'}
        </style>
        <LoaderCircle
          size={18}
          aria-hidden="true"
          style={{ animation: 'qwen-vscode-spin 0.8s linear infinite' }}
        />
        <span>{t('boot.starting')}</span>
      </div>
    );
  }

  return (
    <div
      ref={appRootRef}
      tabIndex={-1}
      style={{
        ...ROOT_STYLE,
        position: 'relative',
        flexDirection: 'column',
        outline: 'none',
      }}
      data-vscode-context='{"webviewSection":"chat-messages"}'
    >
      <style>{VSCODE_EMBEDDED_CSS}</style>
      {sessionHistoryOpen && (
        <SessionHistoryDropdown
          t={t}
          sessions={sessions}
          currentSessionId={runtime.sessionId}
          searchQuery={sessionSearchQuery}
          loading={sessionListLoading}
          hasMore={Boolean(sessionCursor)}
          notice={sessionListNotice}
          error={sessionListError ?? sessionSearchError}
          onSearchChange={(query) => {
            setSessionSearchQuery(query);
            // The transcript scan keys on the normalized query, so a raw edit
            // that leaves it unchanged (e.g. trailing whitespace) schedules no
            // new scan and must not invalidate the current search's error.
            const transcriptQuery = normalizeTranscriptQuery(query);
            if (transcriptQuery !== previousTranscriptQueryRef.current) {
              previousTranscriptQueryRef.current = transcriptQuery;
              setSessionSearchError(undefined);
            }
          }}
          onClose={closeSessionHistory}
          onSearchTranscripts={searchSessionTranscripts}
          onLoadMore={() => void loadSessionHistory(sessionCursor)}
          onSelect={(session) => {
            if (session.sessionId === runtime.sessionId) return;
            closeOpenPermissionDiffs();
            clearInsight();
            closeSessionHistory();
            setEditingMessage(undefined);
            composerRef.current?.clear({ text: true, tags: true });
            setSwitchingSessionId(session.sessionId);
            sessionSwitchStartedAtRef.current = Date.now();
            setSessionTitle(session.displayName || t('session.past'));
            requestAnimationFrame(() => {
              setRuntime((current) =>
                current && current.sessionId !== session.sessionId
                  ? { ...current, sessionId: session.sessionId }
                  : current,
              );
            });
          }}
          onRename={async (session, title) => {
            if (!daemonClient || !runtime.workspaceCwd) {
              return;
            }
            setSessionListError(undefined);
            try {
              const result = await daemonClient
                .workspaceByCwd(runtime.workspaceCwd)
                .updateSessionMetadata(session.sessionId, {
                  displayName: title,
                });
              const displayName = result.displayName || title;
              setSessions((current) =>
                current.map((entry) =>
                  entry.sessionId === session.sessionId
                    ? { ...entry, displayName }
                    : entry,
                ),
              );
              if (session.sessionId === runtime.sessionId) {
                setSessionTitle(displayName);
                if (runtime.hostKind === 'panel') {
                  vscode.postMessage({
                    type: 'updatePanelTitle',
                    data: { title: displayName },
                  });
                }
              }
            } catch (error) {
              setSessionListError(
                error instanceof Error
                  ? error.message
                  : t('session.renameFailed'),
              );
            }
          }}
          onDelete={async (session) => {
            if (
              !daemonClient ||
              !runtime.workspaceCwd ||
              !session.sessionId ||
              session.sessionId === runtime.sessionId
            ) {
              return;
            }
            setSessionListError(undefined);
            try {
              await daemonClient
                .workspaceByCwd(runtime.workspaceCwd)
                .deleteSessionsData([session.sessionId]);
              setSessions((current) =>
                current.filter(
                  (entry) => entry.sessionId !== session.sessionId,
                ),
              );
            } catch (error) {
              setSessionListError(
                error instanceof Error
                  ? error.message
                  : t('session.deleteFailed'),
              );
            }
          }}
        />
      )}
      <div
        style={{
          display: 'flex',
          height: 30,
          flex: '0 0 30px',
          alignItems: 'center',
          gap: 8,
          padding: '0 10px',
          borderBottom: '1px solid var(--vscode-panel-border)',
          background: 'var(--vscode-sideBar-background)',
          color: 'var(--vscode-sideBar-foreground)',
        }}
      >
        <button
          ref={historyButtonRef}
          type="button"
          className="qwen-vscode-header-button"
          title={t('header.history')}
          aria-label={t('header.history')}
          aria-haspopup="dialog"
          aria-expanded={sessionHistoryOpen}
          aria-controls={
            sessionHistoryOpen ? 'qwen-session-history' : undefined
          }
          disabled={Boolean(switchingSessionId || creatingSession)}
          onClick={() => {
            if (sessionHistoryOpen) closeSessionHistory();
            else openSessionHistory();
          }}
          style={{
            display: 'inline-flex',
            minWidth: 0,
            maxWidth: 'calc(100% - 32px)',
            alignItems: 'center',
            gap: 5,
            overflow: 'hidden',
            padding: '2px 6px',
            border: 0,
            borderRadius: 4,
            background: 'transparent',
            color: 'inherit',
            font: 'inherit',
            fontWeight: 600,
            cursor: switchingSessionId || creatingSession ? 'wait' : 'pointer',
            opacity: switchingSessionId || creatingSession ? 0.55 : 1,
          }}
        >
          <span
            style={{
              minWidth: 0,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {sessionTitle}
          </span>
          {sessionTransitionLabel ? (
            <span
              role="status"
              aria-label={sessionTransitionLabel}
              style={{ display: 'inline-flex' }}
            >
              <LoaderCircle
                size={15}
                aria-hidden="true"
                style={{ animation: 'qwen-vscode-spin 0.8s linear infinite' }}
              />
            </span>
          ) : (
            <ChevronDown size={15} strokeWidth={1.8} aria-hidden="true" />
          )}
        </button>
        <span style={{ flex: 1 }} />
        <button
          type="button"
          className="qwen-vscode-header-button"
          title={t('header.newSession')}
          aria-label={t('header.newSession')}
          disabled={Boolean(
            switchingSessionId || creatingSession || authenticated === false,
          )}
          onClick={() => {
            setSessionHistoryOpen(false);
            if (runtime.hostKind === 'panel') {
              vscode.postMessage({
                type: 'openNewChatTab',
                data: currentModelIdRef.current
                  ? { modelId: currentModelIdRef.current }
                  : {},
              });
              return;
            }
            closeOpenPermissionDiffs();
            clearInsight();
            const createNewSession = shellRef.current?.createNewSession;
            if (!createNewSession) return;
            setEditingMessage(undefined);
            composerRef.current?.clear({ text: true, tags: true });
            setCreatingSession(true);
            void createNewSession()
              .then((created) => {
                if (created) {
                  setSessionTitle(t('session.new'));
                  return;
                }
                setHostNotice({
                  tone: 'error',
                  text: t('session.createFailed'),
                });
              })
              .catch((error) => {
                setHostNotice({
                  tone: 'error',
                  text:
                    error instanceof Error
                      ? error.message
                      : t('session.createFailed'),
                });
              })
              .finally(() => setCreatingSession(false));
          }}
          style={{
            display: 'inline-flex',
            width: 24,
            height: 24,
            flex: '0 0 auto',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 0,
            border: 0,
            borderRadius: 4,
            background: 'transparent',
            color: 'inherit',
            cursor:
              switchingSessionId || creatingSession
                ? 'wait'
                : authenticated === false
                  ? 'not-allowed'
                  : 'pointer',
            opacity:
              switchingSessionId || creatingSession || authenticated === false
                ? 0.55
                : 1,
          }}
        >
          <Plus size={16} strokeWidth={1.8} aria-hidden="true" />
        </button>
      </div>
      {hostNotice &&
        (hostNotice.stderr || hostNotice.showDaemonActions ? (
          <div
            role={hostNotice.tone === 'error' ? 'alert' : 'status'}
            style={{
              display: 'flex',
              flexDirection: 'column',
              minWidth: 0,
              alignItems: 'stretch',
              gap: 8,
              padding: '8px 10px',
              borderBottom: '1px solid var(--vscode-panel-border)',
              color:
                hostNotice.tone === 'error'
                  ? 'var(--vscode-errorForeground)'
                  : 'var(--vscode-foreground)',
              background: 'var(--vscode-sideBarSectionHeader-background)',
              fontSize: 12,
            }}
          >
            <div
              style={{
                display: 'flex',
                minWidth: 0,
                alignItems: 'flex-start',
                gap: 8,
              }}
            >
              <span
                style={{
                  minWidth: 0,
                  flex: 1,
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                  lineHeight: 1.4,
                }}
              >
                {hostNotice.text}
              </span>
              <button
                type="button"
                title={t('notice.dismiss')}
                aria-label={t('notice.dismiss')}
                onClick={() => setHostNotice(undefined)}
                style={{
                  display: 'inline-flex',
                  flex: '0 0 auto',
                  width: 20,
                  height: 20,
                  alignItems: 'center',
                  justifyContent: 'center',
                  padding: 0,
                  border: 0,
                  background: 'transparent',
                  color: 'inherit',
                  cursor: 'pointer',
                }}
              >
                <X size={13} aria-hidden="true" />
              </button>
            </div>
            {hostNotice.stderr && (
              <pre
                data-testid="host-notice-stderr"
                style={{ ...STDERR_PRE_STYLE, maxHeight: 160 }}
              >
                {hostNotice.stderr}
              </pre>
            )}
            {hostNotice.showDaemonActions && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                <button
                  type="button"
                  onClick={retryBootstrap}
                  style={{ ...PRIMARY_ACTION_BUTTON_STYLE, padding: '2px 8px' }}
                >
                  {t('boot.reload')}
                </button>
                <button
                  type="button"
                  onClick={showOutputLogs}
                  style={{
                    ...SECONDARY_ACTION_BUTTON_STYLE,
                    padding: '2px 8px',
                  }}
                >
                  {t('boot.viewLogs')}
                </button>
              </div>
            )}
          </div>
        ) : (
          <div
            role={hostNotice.tone === 'error' ? 'alert' : 'status'}
            style={{
              display: 'flex',
              minWidth: 0,
              alignItems: 'center',
              gap: 8,
              padding: '6px 10px',
              borderBottom: '1px solid var(--vscode-panel-border)',
              color:
                hostNotice.tone === 'error'
                  ? 'var(--vscode-errorForeground)'
                  : 'var(--vscode-foreground)',
              background: 'var(--vscode-sideBarSectionHeader-background)',
              fontSize: 12,
            }}
          >
            <span
              style={{
                minWidth: 0,
                flex: 1,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
              title={hostNotice.text}
            >
              {hostNotice.text}
            </span>
            {hostNotice.action && (
              <button
                type="button"
                onClick={() =>
                  vscode.postMessage({
                    type: 'openFile',
                    data: { path: hostNotice.action?.path },
                  })
                }
                style={{
                  flex: '0 0 auto',
                  padding: '2px 6px',
                  border: 0,
                  borderRadius: 3,
                  background: 'var(--vscode-button-secondaryBackground)',
                  color: 'var(--vscode-button-secondaryForeground)',
                  font: 'inherit',
                  cursor: 'pointer',
                }}
              >
                {hostNotice.action.label}
              </button>
            )}
            <button
              type="button"
              title={t('notice.dismiss')}
              aria-label={t('notice.dismiss')}
              onClick={() => setHostNotice(undefined)}
              style={{
                display: 'inline-flex',
                width: 20,
                height: 20,
                alignItems: 'center',
                justifyContent: 'center',
                padding: 0,
                border: 0,
                background: 'transparent',
                color: 'inherit',
                cursor: 'pointer',
              }}
            >
              <X size={13} aria-hidden="true" />
            </button>
          </div>
        ))}
      {(insightProgress || insightReportPath) && (
        <div
          data-testid="insight-status"
          role="status"
          style={{
            display: 'flex',
            minWidth: 0,
            alignItems: 'center',
            gap: 10,
            padding: '6px 10px',
            borderBottom: '1px solid var(--vscode-panel-border)',
            background: 'var(--vscode-sideBarSectionHeader-background)',
            color: 'var(--vscode-foreground)',
            fontSize: 12,
          }}
        >
          {insightProgress ? (
            <>
              <div style={{ minWidth: 0, flex: 1 }}>
                <div
                  style={{
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {insightProgress.stage}
                </div>
                <div
                  title={insightProgress.detail ?? t('insight.progressDetail')}
                  style={{
                    overflow: 'hidden',
                    color: 'var(--vscode-descriptionForeground)',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {insightProgress.detail ?? t('insight.progressDetail')}
                </div>
              </div>
              <span
                style={{ flex: '0 0 auto', fontVariantNumeric: 'tabular-nums' }}
              >
                {Math.max(
                  0,
                  Math.min(100, Math.round(insightProgress.progress)),
                )}
                %
              </span>
            </>
          ) : (
            <>
              <span
                title={insightReportPath}
                style={{
                  minWidth: 0,
                  flex: 1,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {t('insight.ready')} {insightReportPath}
              </span>
              <button
                type="button"
                onClick={() =>
                  vscode.postMessage({
                    type: 'openInsightReport',
                    data: { path: insightReportPath },
                  })
                }
                style={{
                  flex: '0 0 auto',
                  padding: '2px 8px',
                  border: 0,
                  borderRadius: 3,
                  background: 'var(--vscode-button-secondaryBackground)',
                  color: 'var(--vscode-button-secondaryForeground)',
                  font: 'inherit',
                  cursor: 'pointer',
                }}
              >
                Open
              </button>
            </>
          )}
        </div>
      )}
      {subscriptionFlowId && subscriptionTransport ? (
        <QwenOnboarding
          connecting={false}
          t={t}
          onGetStarted={() => {
            void openAuthentication();
          }}
        >
          <QwenSubscriptionPanel
            key={subscriptionFlowId}
            transport={subscriptionTransport}
            language={language}
            theme={theme}
            style={
              {
                ...SHELL_STYLE,
                '--font-mono': 'var(--vscode-font-family)',
                height: 'auto',
                padding: 0,
                overflow: 'visible',
                background: 'transparent',
              } as CSSProperties
            }
            onOpenExternal={(url) =>
              vscode.postMessage({ type: 'openExternalUrl', data: { url } })
            }
            onSignedOut={() =>
              vscode.postMessage({
                type: 'qwenSubscriptionSignedOut',
                data: { flowId: subscriptionFlowId },
              })
            }
            onClose={() =>
              vscode.postMessage({
                type: 'qwenSubscriptionCancel',
                data: { flowId: subscriptionFlowId },
              })
            }
            onOtherProviders={() =>
              vscode.postMessage({
                type: 'qwenSubscriptionOtherProviders',
                data: { flowId: subscriptionFlowId },
              })
            }
            onAuthError={(message) =>
              vscode.postMessage({
                type: 'qwenSubscriptionError',
                data: { flowId: subscriptionFlowId, message },
              })
            }
            onActivate={activateSubscription}
            onActivated={(message) =>
              vscode.postMessage({
                type: 'qwenSubscriptionComplete',
                data: { flowId: subscriptionFlowId, message },
              })
            }
          />
        </QwenOnboarding>
      ) : null}
      {/* Keep the session providers mounted when subscription login replaces the view. */}
      {authenticated === false && !signedOut ? (
        subscriptionFlowId ? null : (
          <QwenOnboarding
            connecting={authConnecting}
            error={authError}
            t={t}
            onGetStarted={() => {
              void openAuthentication();
            }}
          />
        )
      ) : (
        <WebShellWithProviders
          clientType="vscode"
          baseUrl={runtime.baseUrl}
          token={runtime.token}
          fetch={daemonFetch}
          clientId={runtime.clientId}
          lockWorkspaceCwd={runtime.workspaceCwd}
          sessionId={runtime.sessionId}
          className="qwen-code-vscode-web-shell"
          style={SHELL_STYLE}
          viewHidden={Boolean(subscriptionFlowId)}
          theme={theme}
          // No `language` prop on purpose: the shell resolves its own UI
          // language (daemon setting, then browser locale), so a pick in its
          // settings dialog is not reset to the host chrome language.
          // `readLanguage` above feeds only the chrome's own copy table.
          sessionSourceType={
            runtime.sessionId ? undefined : VSCODE_SESSION_SOURCE_TYPE
          }
          shellRef={shellRef}
          subscriptionDraft={subscriptionDraft}
          header={{ items: [] }}
          onSessionIdChange={(sessionId) => {
            if (switchingSessionId && sessionId !== switchingSessionId) return;
            if (sessionId) setSubscriptionDraft(undefined);
            webShellPermissionRequestIdRef.current = undefined;
            clearInsight();
            setEditingMessage(undefined);
            vscode.postMessage({
              type: 'webShellSessionChanged',
              data: {
                sessionId,
                workspaceCwd: runtime.workspaceCwd,
              },
            });
            setRuntime((current) =>
              current && current.sessionId !== sessionId
                ? { ...current, sessionId }
                : current,
            );
            if (sessionId === switchingSessionId) {
              const remaining = Math.max(
                0,
                SESSION_SWITCH_MIN_VISIBLE_MS -
                  (Date.now() - sessionSwitchStartedAtRef.current),
              );
              if (sessionSwitchTimerRef.current) {
                clearTimeout(sessionSwitchTimerRef.current);
              }
              sessionSwitchTimerRef.current = setTimeout(() => {
                setSwitchingSessionId(undefined);
                sessionSwitchTimerRef.current = undefined;
              }, remaining);
            }
          }}
          onSessionInfoChange={({ sessionId, sessionName }) => {
            if (!switchingSessionId || sessionId === switchingSessionId) {
              const title = sessionName || t('session.new');
              setSessionTitle(title);
              if (runtime.hostKind === 'panel') {
                vscode.postMessage({
                  type: 'updatePanelTitle',
                  data: { title },
                });
              }
            }
          }}
          onModelChange={(modelId, authType) => {
            vscode.postMessage({
              type: 'webShellModelChanged',
              data: { workspaceCwd: runtime.workspaceCwd, modelId, authType },
            });
          }}
          onError={handleShellError}
          sidebar={false}
          compactThinking
          collapseCompletedTurns
          hostOwnsEditDiffPreview={hostOwnsEditDiffPreview}
          composerToolbarActions={COMPOSER_TOOLBAR_ACTIONS}
          mainModelFilter={isVsCodeModelVisible}
          compactComposerOverlays
          autoSubmitSlashCommands
          askUserFreeTextLabel={t('askUser.other')}
          additionalSlashCommands={slashCommands}
          hiddenSlashCommands={[...VSCODE_HIDDEN_SLASH_COMMANDS]}
          hiddenSlashCommandScope="builtins"
          onSlashCommand={({ command, input }) => {
            if (command === 'auth' || command === 'login') {
              void openAuthentication();
              return true;
            }
            if (command === 'logout' || command === 'upgrade') {
              vscode.postMessage({ type: command, data: {} });
              return true;
            }
            if (command === 'account') {
              vscode.postMessage({ type: 'getAccountInfo', data: {} });
              return true;
            }
            if (command === 'export') {
              vscode.postMessage({
                type: 'exportSession',
                data: { text: input, sessionId: runtime.sessionId },
              });
              return true;
            }
            return false;
          }}
          contextUsageAlwaysVisible
          userMessageEditing
          cycleModeOnTab
          onUserMessageEditRequest={(turnIndex, content) => {
            const queuedPrompt = latestSubmittedPromptRef.current;
            const queuedPromptForEdit =
              queuedPrompt &&
              queuedPrompt.sessionId === runtime.sessionId &&
              queuedPrompt.prompt !== content
                ? queuedPrompt
                : undefined;
            const editsQueuedPrompt = queuedPromptForEdit !== undefined;
            const editContent = queuedPromptForEdit
              ? queuedPromptForEdit.prompt
              : content;
            const target =
              transcriptBlocksRef.current.filter(isEditableUserBlock)[
                turnIndex
              ];
            if (!editsQueuedPrompt && !target) return false;
            composerRef.current?.clear({ text: true, tags: true });
            composerRef.current?.setText(editContent);
            composerRef.current?.focus?.();
            setEditingMessage({
              blockId: editsQueuedPrompt ? undefined : target?.id,
            });
            return true;
          }}
          onSessionChange={(event) => {
            if (event.type === 'submit') {
              latestSubmittedPromptRef.current = event.queued
                ? { sessionId: event.sessionId, prompt: event.prompt }
                : undefined;
            } else if (
              latestSubmittedPromptRef.current?.sessionId === event.sessionId
            ) {
              latestSubmittedPromptRef.current = undefined;
            }
          }}
          messageTurnOutputs={['file']}
          onFileReviewOpen={openReviewDiff}
          onWorkspaceFileOpen={(path) =>
            vscode.postMessage({ type: 'openFile', data: { path } })
          }
          onInsightReportOpen={(path) =>
            vscode.postMessage({
              type: 'openInsightReport',
              data: { path },
            })
          }
          onTranscriptChange={updateTranscript}
          composerPlaceholders={{
            idle: t('composer.placeholder'),
          }}
          composerRef={composerRef}
          prepareSubmit={async (submission) => {
            if (submission.source === 'mcp-app') return undefined;
            if (editingMessage) {
              const { blockId } = editingMessage;
              setEditingMessage(undefined);
              const sessionId = submission.sessionId ?? runtime.sessionId;
              if (!daemonClient || !sessionId) {
                throw new Error(t('composer.editUnavailable'));
              }
              const blocks = transcriptBlocksRef.current;
              const userBlocks = blocks.filter(isEditableUserBlock);
              const target =
                blockId === undefined
                  ? userBlocks.at(-1)
                  : userBlocks.find((block) => block.id === blockId);
              // The clear above is unconditional so no refusal can wedge the
              // next send, but a transient daemon failure has to re-arm the
              // edit: the message says "Please try again", and a retry that
              // skipped the rewind would append the edited text as a new turn
              // instead of replacing the original. Only permanent 4xx refusals
              // stay cleared, so a rewind that can never succeed cannot wedge
              // the composer again. Never `cancelMessageEditing` here — it
              // wipes the composer text the retry needs.
              const rearmOnTransientFailure = (error: unknown) => {
                if (runtimeRef.current?.sessionId !== sessionId) return;
                if (error instanceof DaemonHttpError && error.status < 500) {
                  return;
                }
                setEditingMessage({ blockId });
              };
              let snapshots: Awaited<
                ReturnType<typeof daemonClient.getRewindSnapshots>
              >['snapshots'];
              try {
                ({ snapshots } =
                  await daemonClient.getRewindSnapshots(sessionId));
              } catch (err) {
                rearmOnTransientFailure(err);
                throw new Error(t('composer.editFailed'), { cause: err });
              }
              const matches =
                target?.promptId &&
                findDaemonRewindUserBlock(blocks, target.promptId)?.id ===
                  target.id
                  ? snapshots.filter(
                      (entry) => entry.daemonPromptId === target.promptId,
                    )
                  : [];
              const snapshot = matches.length === 1 ? matches[0] : undefined;
              if (!snapshot || !target) {
                const reason =
                  snapshots.length > 0 &&
                  snapshots.every((entry) => !entry.daemonPromptId)
                    ? 'composer.editIdentityUnavailable'
                    : 'composer.editExpired';
                throw new Error(t(reason));
              }
              try {
                // No X-Qwen-Client-Id on purpose: the daemon registers a
                // session-bound id (`client_<uuid>`) at create/load that the
                // raw DaemonClient here never learns, and the extension's own
                // `vscode-<uuid>` is not registered either — sending it makes
                // the rewind 400 `invalid_client_id`. Like the host's other
                // session mutations (rename, delete), the rewind is
                // unattributed and still token-authenticated.
                await daemonClient.rewindSession(sessionId, snapshot.promptId, {
                  rewindFiles: false,
                });
              } catch (err) {
                rearmOnTransientFailure(err);
                throw new Error(t('composer.editFailed'), { cause: err });
              }
              clearInsight();
              // The daemon delivers `session.rewound` on the session stream,
              // which lands in the transcript store after the rewind HTTP
              // response resolves. Returning now would let the web shell add
              // its optimistic user message before the rewind event truncates
              // the transcript, and that late truncation would wipe the
              // message from the view. Skip the failure when the user has
              // navigated to another session — the send is cancelled on
              // switch and the transcript reloads from the daemon anyway.
              if (
                !(await waitForRewindApplied(
                  () => transcriptBlocksRef.current,
                  userBlocks.indexOf(target),
                )) &&
                runtimeRef.current?.sessionId === sessionId
              ) {
                throw new Error(t('composer.editSyncFailed'));
              }
            }

            if (!activeFile || !includeActiveFile) return undefined;
            const normalizedFile = activeFile.filePath.replace(/\\/g, '/');
            // `workspaceCwd` is canonical — the daemon matches workspaces by
            // realpath — while `activeFile.filePath` is VS Code's raw
            // `uri.fsPath`, so in a symlinked folder the two sit in different
            // path spaces. Try both spellings: on a miss the strip silently
            // degrades to a bare basename, the prompt says `@foo.ts` instead
            // of `@src/foo.ts`, and the picker-annotation dedup below misses
            // with it.
            const workspacePrefixes = [
              runtime.workspaceCwd,
              runtime.editorWorkspaceCwd,
            ]
              .filter((cwd): cwd is string => Boolean(cwd))
              .map((cwd) => cwd.replace(/\\/g, '/'));
            let relativePath = activeFile.fileName;
            for (const prefix of workspacePrefixes) {
              if (normalizedFile.startsWith(`${prefix}/`)) {
                relativePath = normalizedFile.slice(prefix.length + 1);
                break;
              }
            }
            const reference = `@${relativePath}`;
            const selectedLines = activeFile.selection
              ? ` (selected lines ${activeFile.selection.startLine}-${activeFile.selection.endLine})`
              : '';
            // Mention annotations carry the workspace-relative path the
            // file picker produced, so compare in both path spaces.
            const alreadyIncluded = submission.inputAnnotations.some(
              (annotation) =>
                annotation.reference.value === activeFile.filePath ||
                annotation.reference.value === relativePath,
            );
            // Bounded match: `@editor.ts` must not suppress a typed
            // `@editor.tsx` mention of a sibling file.
            const mentionsReference =
              submission.prompt === reference ||
              submission.prompt.startsWith(`${reference} `);
            const prefix =
              alreadyIncluded || mentionsReference
                ? ''
                : `${reference}${selectedLines} `;
            const prompt = `${prefix}${submission.prompt}`;
            const inputAnnotations = submission.inputAnnotations.map(
              (annotation) =>
                prefix
                  ? {
                      ...annotation,
                      start: annotation.start + prefix.length,
                      end: annotation.end + prefix.length,
                    }
                  : annotation,
            );
            if (!alreadyIncluded) {
              inputAnnotations.unshift({
                type: 'reference',
                start: 0,
                end: reference.length,
                text: reference,
                reference: {
                  id: `vscode-active-file:${activeFile.filePath}`,
                  kind: 'file',
                  label: activeFile.fileName,
                  value: activeFile.filePath,
                  metadata: {
                    path: activeFile.filePath,
                    selection: activeFile.selection,
                  },
                  serialized: reference,
                },
              });
            }
            return {
              prompt,
              inputAnnotations,
            };
          }}
          renderComposerHeader={() =>
            editingMessage ? (
              <div
                style={{
                  display: 'flex',
                  minWidth: 0,
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  color: 'var(--vscode-descriptionForeground)',
                  fontSize: 12,
                }}
              >
                <span
                  style={{
                    minWidth: 0,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {t('composer.editing')}
                </span>
                <button
                  type="button"
                  className="qwen-vscode-toolbar-button"
                  title={t('composer.cancelEditing')}
                  aria-label={t('composer.cancelEditing')}
                  onClick={cancelMessageEditing}
                  style={{
                    display: 'inline-flex',
                    width: 22,
                    height: 22,
                    flex: '0 0 22px',
                    alignItems: 'center',
                    justifyContent: 'center',
                    padding: 0,
                    border: 0,
                    borderRadius: 4,
                    background: 'transparent',
                    color: 'inherit',
                    cursor: 'pointer',
                  }}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </div>
            ) : null
          }
          renderComposerToolbarStart={({ disabled, currentModel }) => {
            currentModelIdRef.current = currentModel || undefined;
            return (
              <span className="qwen-vscode-toolbar-start">
                <button
                  type="button"
                  className="qwen-vscode-toolbar-button"
                  title={t('composer.attachFile')}
                  aria-label={t('composer.attachFile')}
                  disabled={disabled}
                  onClick={() =>
                    vscode.postMessage({ type: 'attachFile', data: {} })
                  }
                  style={{
                    display: 'inline-flex',
                    width: 28,
                    height: 28,
                    flex: '0 0 28px',
                    alignItems: 'center',
                    justifyContent: 'center',
                    padding: 0,
                    border: 0,
                    borderRadius: 6,
                    color: 'var(--agent-gray-500)',
                    background: 'transparent',
                    opacity: disabled ? 0.45 : 1,
                    cursor: disabled ? 'default' : 'pointer',
                  }}
                >
                  <Paperclip size={15} strokeWidth={1.75} aria-hidden="true" />
                </button>
                {activeFile && (
                  <button
                    type="button"
                    className="qwen-vscode-toolbar-button qwen-vscode-active-file"
                    title={`${includeActiveFile ? t('context.included') : t('context.excluded')}: ${activeFile.filePath}`}
                    aria-label={
                      includeActiveFile
                        ? t('context.exclude')
                        : t('context.include')
                    }
                    onClick={() => setIncludeActiveFile((current) => !current)}
                    style={{
                      display: 'inline-flex',
                      minWidth: 28,
                      maxWidth: 'min(150px, 38vw)',
                      height: 28,
                      alignItems: 'center',
                      gap: 4,
                      overflow: 'hidden',
                      padding: '0 7px',
                      border: 0,
                      borderRadius: 6,
                      color: 'var(--agent-gray-500)',
                      background: 'transparent',
                      opacity: includeActiveFile ? 1 : 0.5,
                      cursor: 'pointer',
                    }}
                  >
                    <FileText
                      size={15}
                      strokeWidth={1.75}
                      aria-hidden="true"
                      style={{ flex: '0 0 auto' }}
                    />
                    <span className="qwen-vscode-active-file-label">
                      {activeFile.selection
                        ? `${activeFile.selection.endLine - activeFile.selection.startLine + 1} lines selected`
                        : activeFile.fileName}
                    </span>
                  </button>
                )}
              </span>
            );
          }}
        />
      )}
      {accountInfo && (
        <div
          role="presentation"
          onClick={() => setAccountInfo(undefined)}
          style={{
            position: 'absolute',
            inset: 0,
            zIndex: 1100,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 12,
            background: 'rgba(0, 0, 0, 0.45)',
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="qwen-account-info-title"
            onClick={(event) => event.stopPropagation()}
            style={{
              display: 'flex',
              width: 'min(480px, 100%)',
              maxHeight: 'min(480px, calc(100% - 24px))',
              flexDirection: 'column',
              overflow: 'hidden',
              border: '1px solid var(--vscode-widget-border)',
              borderRadius: 6,
              background: 'var(--vscode-editorWidget-background)',
              color: 'var(--vscode-editorWidget-foreground)',
              boxShadow: '0 8px 24px rgba(0, 0, 0, 0.35)',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                padding: '10px 12px',
                borderBottom: '1px solid var(--vscode-widget-border)',
              }}
            >
              <strong id="qwen-account-info-title" style={{ flex: 1 }}>
                {t('account.title')}
              </strong>
              <button
                type="button"
                title={t('common.close')}
                aria-label={t('common.close')}
                onClick={() => setAccountInfo(undefined)}
                style={{
                  display: 'inline-flex',
                  width: 22,
                  height: 22,
                  alignItems: 'center',
                  justifyContent: 'center',
                  padding: 0,
                  border: 0,
                  borderRadius: 3,
                  background: 'transparent',
                  color: 'inherit',
                  cursor: 'pointer',
                }}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'max-content minmax(0, 1fr)',
                gap: '8px 14px',
                overflow: 'auto',
                padding: 12,
                fontSize: 12,
              }}
            >
              {accountInfo.error ? (
                <>
                  <span
                    style={{ color: 'var(--vscode-descriptionForeground)' }}
                  >
                    {t('account.error')}
                  </span>
                  <span style={{ color: 'var(--vscode-errorForeground)' }}>
                    {accountInfo.error}
                  </span>
                </>
              ) : (
                <>
                  <span
                    style={{ color: 'var(--vscode-descriptionForeground)' }}
                  >
                    {t('account.authType')}
                  </span>
                  <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                    {accountInfo.authType || t('account.unknown')}
                  </span>
                  {accountInfo.envKey && (
                    <>
                      <span
                        style={{ color: 'var(--vscode-descriptionForeground)' }}
                      >
                        {t('account.envKey')}
                      </span>
                      <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                        {accountInfo.envKey}
                      </span>
                    </>
                  )}
                  {accountInfo.baseUrl && (
                    <>
                      <span
                        style={{ color: 'var(--vscode-descriptionForeground)' }}
                      >
                        {t('account.baseUrl')}
                      </span>
                      <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                        {accountInfo.baseUrl}
                      </span>
                    </>
                  )}
                  {accountInfo.modelId && (
                    <>
                      <span
                        style={{ color: 'var(--vscode-descriptionForeground)' }}
                      >
                        {t('account.model')}
                      </span>
                      <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                        {accountInfo.modelId}
                      </span>
                    </>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
