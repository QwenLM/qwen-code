/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type RefObject,
} from 'react';
import { SquareTerminalIcon } from 'lucide-react';
import type {
  DaemonClient,
  DaemonSessionListPage,
} from '@qwen-code/sdk/daemon';
import {
  isWebShellSessionSource,
  SESSION_LIST_PAGE_SIZE,
} from '../../constants/sessions';
import { useI18n } from '../../i18n';
import { terminalResources } from '../../i18n/terminal-resources';
import {
  getWorktreeGitLockedError,
  getWorktreeRestoreIntegrityError,
  isAcpChildCapacityError,
  isSystemOverloadedError,
} from '../../daemon/session/httpErrors';
import {
  loadSessionCatalogOnce,
  resolveSessionCatalogRouteKind,
  type SessionCatalogRouteCapabilities,
} from '../../session-catalog/session-catalog-store';
import { isCoarsePointerDevice } from '../../hooks/useIsTouchComposer';
import { getShadowAwareActiveElement } from '../../utils/dom';
import { isAbortError } from '../../utils/errorDetail';
import { handleShadowDialogTab } from '../table-analysis/shadow-dialog-tab';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '../ui/dialog';
import type { ArtifactPanelTab } from './ArtifactPanel';

type Tab = { kind: string; id: string; title: string; workspaceCwd?: string };
export interface TerminalScope {
  cwd: string;
  sessionId?: string;
  routeKind?: 'legacy' | 'qualified';
  addButtonRef?: RefObject<HTMLButtonElement | null>;
  catalog?: {
    client: DaemonClient;
    saved: (sessionId: string) => readonly Tab[];
    locate: (sessionId: string, tabId: string) => void;
  };
}

export function useTerminalManager(scope?: TerminalScope) {
  const { language } = useI18n();
  const [open, setOpen] = useState(false);
  const focus = useRef<(() => void) | null>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const internalAddButtonRef = useRef<HTMLButtonElement>(null);
  const addButtonRef = scope?.addButtonRef ?? internalAddButtonRef;
  const emptyActionFocus = useRef<HTMLButtonElement>(null);
  const pendingMenuOpen = useRef(false);
  const scopeAvailable = Boolean(scope);
  useLayoutEffect(() => {
    pendingMenuOpen.current = false;
    setOpen(false);
  }, [scopeAvailable, scope?.cwd, scope?.sessionId, scope?.catalog?.client]);
  const show = (trigger?: HTMLElement | null) => {
    const active = document.activeElement;
    returnFocus.current =
      trigger ??
      (active instanceof HTMLElement &&
      active !== document.body &&
      active !== document.documentElement
        ? active
        : null);
    setOpen(true);
  };
  const item = scope
    ? {
        key: 'manage-terminals',
        label: terminalResources[language].manage,
        onSelect: () => {
          pendingMenuOpen.current = true;
        },
      }
    : undefined;
  return {
    item,
    open,
    focus,
    returnFocus,
    addButtonRef,
    emptyActionFocus,
    show,
    terminalPaneRef(node: HTMLDivElement | null) {
      // A late xterm mount or snapshot can focus the background pane.
      if (node) node.inert = open && scopeAvailable;
    },
    onMenuCloseAutoFocus(event: Event) {
      if (!pendingMenuOpen.current) return;
      pendingMenuOpen.current = false;
      event.preventDefault();
      show(addButtonRef.current);
    },
    dismiss: () => setOpen(false),
  };
}

export function terminalManagerEmptyActions(
  manager: ReturnType<typeof useTerminalManager>,
) {
  return manager.item
    ? [
        {
          key: manager.item.key,
          icon: <SquareTerminalIcon strokeWidth={1.6} aria-hidden="true" />,
          title: manager.item.label,
          testId: 'right-panel-manage-terminals',
          buttonRef: manager.emptyActionFocus,
          onSelect: (event?: MouseEvent<HTMLButtonElement>) =>
            manager.show(event?.currentTarget ?? manager.addButtonRef.current),
        },
      ]
    : [];
}

export function TerminalManagerHost({
  manager,
  scope,
  tabs,
  onSelect,
  onClose,
}: {
  manager: ReturnType<typeof useTerminalManager>;
  scope: TerminalScope;
  tabs: readonly ArtifactPanelTab[];
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
}) {
  const restoreFocus = () => {
    const returnTarget = manager.returnFocus.current;
    const fallbackTarget = manager.addButtonRef.current;
    const fallback = fallbackTarget?.isConnected
      ? fallbackTarget
      : manager.emptyActionFocus.current?.isConnected
        ? manager.emptyActionFocus.current
        : null;
    const target =
      returnTarget &&
      returnTarget !== document.body &&
      returnTarget !== document.documentElement
        ? returnTarget
        : fallback;
    if (target?.isConnected) target.focus();
    if (!target || getShadowAwareActiveElement(target) !== target)
      fallback?.focus();
  };
  return (
    <TerminalResources
      key={`${scope.cwd}\0${scope.sessionId ?? ''}`}
      scope={scope}
      tabs={tabs}
      onSelect={onSelect}
      onClose={onClose}
      focusSelected={() => manager.focus.current?.()}
      restoreFocus={restoreFocus}
      dismiss={manager.dismiss}
    />
  );
}

export function createTerminalJump() {
  let pending:
    | { key: string; id: string; cwd: string; current: () => boolean }
    | undefined;
  return {
    scope({
      enabled,
      cwd,
      sessionId,
      routeKind,
      client,
      panels,
      keyFor,
      load,
      invocation,
      report,
    }: {
      enabled: boolean;
      cwd?: string;
      sessionId?: string;
      routeKind?: 'legacy' | 'qualified';
      client?: DaemonClient;
      panels: { current: Record<string, { tabs: readonly Tab[] }> };
      keyFor: (id: string, cwd: string) => string | undefined;
      load: (id: string, cwd: string) => Promise<void>;
      invocation: { current: number };
      report: (error: unknown) => void;
    }): TerminalScope | undefined {
      if (!enabled || !cwd) return;
      if (!client) return { cwd, sessionId, routeKind };
      return {
        cwd,
        sessionId,
        routeKind,
        catalog: {
          client,
          saved: (id) => panels.current[keyFor(id, cwd)!]?.tabs ?? [],
          locate: (owner, id) => {
            const request = load(owner, cwd);
            const generation = invocation.current;
            const jump = {
              key: keyFor(owner, cwd)!,
              id,
              cwd,
              current: () => generation === invocation.current,
            };
            pending = jump;
            void request.catch((error: unknown) => {
              if (pending !== jump) return;
              pending = undefined;
              if (jump.current()) report(error);
            });
          },
        },
      };
    },
    cancel(key?: string) {
      if (key === undefined || pending?.key === key) pending = undefined;
    },
    isPending() {
      return pending !== undefined;
    },
    take(key: string, tabs: ArtifactPanelTab[], superseded = false) {
      const jump = pending;
      if (!jump || jump.key !== key) return;
      pending = undefined;
      if (superseded || !jump.current()) return;
      return tabs.find(
        (tab) =>
          tab.kind === 'terminal' &&
          tab.workspaceCwd === jump.cwd &&
          tab.id === jump.id,
      )?.id;
    },
  };
}

export function TerminalResources({
  scope,
  tabs,
  onSelect,
  onClose,
  focusSelected,
  restoreFocus,
  dismiss,
}: {
  scope: TerminalScope;
  tabs: readonly ArtifactPanelTab[];
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  focusSelected?: () => void;
  restoreFocus?: () => void;
  dismiss: () => void;
}) {
  const { t, language } = useI18n();
  const afterClose = useRef<(() => void) | undefined>(undefined);
  const contentRef = useRef<HTMLDivElement>(null);
  const m = terminalResources[language];
  const [touch] = useState(isCoarsePointerDevice);
  const { cwd, sessionId, catalog } = scope;
  const routeKind = scope.routeKind ?? 'qualified';
  const client = catalog?.client;
  const [page, setPage] = useState<DaemonSessionListPage | 'failed'>();
  useEffect(() => {
    if (!client) return;
    let cancelled = false;
    setPage(undefined);
    void loadSessionCatalogOnce(
      client,
      {
        routeKind,
        workspaceCwd: cwd,
        options: { archiveState: 'active', pageSize: SESSION_LIST_PAGE_SIZE },
      },
      { fresh: true },
    ).then(
      (page) => {
        if (!cancelled) setPage(page);
      },
      () => {
        if (!cancelled) setPage('failed');
      },
    );
    return () => {
      cancelled = true;
    };
  }, [client, cwd, routeKind]);

  const matches = (tab: Tab) =>
    tab.kind === 'terminal' && tab.workspaceCwd === cwd;
  const rows: {
    tab: Tab;
    owner: string;
    sessionId?: string;
    target?: string;
  }[] = [];
  for (const tab of tabs) {
    if (tab.kind === 'terminal' && matches(tab))
      rows.push({ tab, owner: m.current, sessionId });
  }
  if (catalog && page && page !== 'failed') {
    for (const session of page.sessions) {
      if (
        !session.sessionId ||
        session.sessionId === sessionId ||
        session.workspaceCwd !== cwd ||
        session.isArchived ||
        session.scheduledTaskPending ||
        !isWebShellSessionSource(session.sourceType)
      )
        continue;
      for (const tab of catalog.saved(session.sessionId)) {
        if (matches(tab))
          rows.push({
            tab,
            owner:
              session.displayName?.trim() ||
              `${t('sidebar.untitledSession')} · ${session.sessionId.slice(0, 8)}`,
            sessionId: session.sessionId,
            target: session.sessionId,
          });
      }
    }
  }
  const ownerSessions = new Map<string, Set<string>>();
  for (const row of rows) {
    const ids = ownerSessions.get(row.owner) ?? new Set<string>();
    if (row.sessionId) ids.add(row.sessionId);
    ownerSessions.set(row.owner, ids);
  }
  const ownerPrefix = new Map<string, number>();
  for (const [owner, ids] of ownerSessions) {
    if (ids.size <= 1) continue;
    const list = [...ids];
    let length = 8;
    while (
      length < Math.max(...list.map((id) => id.length)) &&
      new Set(list.map((id) => id.slice(0, length))).size !== list.length
    )
      length++;
    ownerPrefix.set(owner, length);
  }
  for (const row of rows) {
    const length = ownerPrefix.get(row.owner);
    if (length && row.sessionId)
      row.owner = `${row.owner} · ${row.sessionId.slice(0, length)}`;
  }
  const names = new Map<string, number>();
  for (const { owner, tab } of rows) {
    const name = `${owner} · ${tab.title}`;
    names.set(name, (names.get(name) ?? 0) + 1);
  }
  const numbers = new Map<string, number>();
  for (const row of rows) {
    const name = `${row.owner} · ${row.tab.title}`;
    if (names.get(name) === 1) continue;
    let number = numbers.get(name) ?? 1;
    while (names.has(`${name} · #${number}`)) number++;
    numbers.set(name, number + 1);
    row.tab = { ...row.tab, title: `${row.tab.title} · #${number}` };
  }
  const partial =
    page !== undefined &&
    page !== 'failed' &&
    (page.nextCursor !== undefined || page.truncated || page.liveMergeFailed);
  const completeCatalog =
    !client || (page !== undefined && page !== 'failed' && !partial);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (open) return;
        afterClose.current = restoreFocus;
        dismiss();
      }}
    >
      <DialogContent
        ref={contentRef}
        tabIndex={-1}
        className="grid-cols-1 sm:max-w-lg"
        onKeyDown={handleShadowDialogTab}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          (afterClose.current ?? restoreFocus)?.();
        }}
      >
        <DialogTitle className="pe-8">{m.manage}</DialogTitle>
        <DialogDescription>{m.note}</DialogDescription>
        <div role="status" className="tabular-nums">
          {m.saved}: {rows.length} {client && !page && t('common.loading')}
          {page === 'failed' ? t('common.failedToLoad') : partial && m.partial}
        </div>
        {!rows.length && completeCatalog && (
          <p className="text-sm text-muted-foreground">{m.empty}</p>
        )}
        <ul className="divide-y">
          {rows.map(({ tab, owner, target }) => (
            <li
              key={`${target}:${tab.id}`}
              className="flex flex-wrap items-center gap-2 py-2"
            >
              <div className="min-w-0 flex-[1_1_9rem] [overflow-wrap:anywhere]">
                <div className="text-xs text-muted-foreground">{owner}</div>
                <bdi>{tab.title}</bdi>
              </div>
              <div className="flex flex-wrap gap-1">
                <Button
                  size="sm"
                  variant="outline"
                  className={touch ? 'h-[44px] min-w-[44px]' : undefined}
                  aria-label={`${t('common.open')}: ${owner} · ${tab.title}`}
                  onClick={() => {
                    afterClose.current = target
                      ? restoreFocus
                      : () => {
                          restoreFocus?.();
                          focusSelected?.();
                        };
                    dismiss();
                    if (target) catalog?.locate(target, tab.id);
                    else onSelect(tab.id);
                  }}
                >
                  {t('common.open')}
                </Button>
                {!target && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className={touch ? 'h-[44px] min-w-[44px]' : undefined}
                    data-terminal-manager-close=""
                    aria-label={`${t('terminal.tabs.close')}: ${tab.title}`}
                    onClick={(event) => {
                      const closeButton = event.currentTarget;
                      const closeButtons = () =>
                        Array.from(
                          contentRef.current?.querySelectorAll<HTMLButtonElement>(
                            '[data-terminal-manager-close]',
                          ) ?? [],
                        );
                      const rowIndex = closeButtons().indexOf(closeButton);
                      onClose(tab.id);
                      setTimeout(() => {
                        if (closeButton.isConnected) return;
                        const buttons = closeButtons();
                        const next =
                          buttons[Math.min(rowIndex, buttons.length - 1)];
                        (next ?? contentRef.current)?.focus();
                      }, 0);
                    }}
                  >
                    {t('terminal.tabs.close')}
                  </Button>
                )}
              </div>
            </li>
          ))}
        </ul>
      </DialogContent>
    </Dialog>
  );
}

export function createTerminalJumpScope(
  jump: ReturnType<typeof createTerminalJump>,
  {
    enabled,
    cwd,
    runtime: { workspace, connection, sidebarOptions },
    addButtonRef,
    panels,
    keyFor,
    load,
    invocation,
    reportError,
    pushToast,
    fallback,
  }: {
    enabled: boolean;
    cwd?: string;
    runtime: {
      workspace: {
        client: DaemonClient;
        capabilities?: SessionCatalogRouteCapabilities;
      };
      connection: { sessionId?: string };
      sidebarOptions: { enabled: boolean };
    };
    addButtonRef?: RefObject<HTMLButtonElement | null>;
    panels: { current: Record<string, { tabs: readonly Tab[] }> };
    keyFor: (id: string, cwd: string) => string | undefined;
    load: (id: string, cwd: string) => Promise<void>;
    invocation: { current: number };
    reportError: (error: unknown, fallback: string) => void;
    pushToast: (tone: 'error', message: string) => void;
    fallback: string;
  },
) {
  const scope = jump.scope({
    enabled,
    cwd,
    sessionId: connection.sessionId,
    routeKind: resolveSessionCatalogRouteKind(
      workspace.client,
      workspace.capabilities,
      cwd,
    ),
    client: sidebarOptions.enabled ? workspace.client : undefined,
    panels,
    keyFor,
    load,
    invocation,
    report: (error) => {
      if (isAbortError(error)) return;
      if (
        isSystemOverloadedError(error) ||
        isAcpChildCapacityError(error) ||
        getWorktreeGitLockedError(error) ||
        getWorktreeRestoreIntegrityError(error)
      ) {
        reportError(error, fallback);
        return;
      }
      console.error('[web-shell]', error);
      pushToast('error', fallback);
    },
  });
  return scope && { ...scope, addButtonRef };
}

export function isTerminalWorkspaceAvailable(
  webTerminalAvailable: boolean,
  managedMode: boolean,
  visibleWorkspaces: readonly { trusted: boolean; cwd: string }[],
  panelWorkspaceCwd: string | undefined,
) {
  return (
    webTerminalAvailable &&
    !managedMode &&
    visibleWorkspaces.some(
      (workspace) => workspace.trusted && workspace.cwd === panelWorkspaceCwd,
    )
  );
}

export function useFocus(floating: boolean, open: boolean) {
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const fallbackRef = useRef<HTMLDivElement>(null);
  const previousFloatingRef = useRef(floating);
  useLayoutEffect(() => {
    if (previousFloatingRef.current === floating) return;
    previousFloatingRef.current = floating;
    if (!open || document.activeElement !== document.body) return;
    if (addButtonRef.current) {
      addButtonRef.current.focus();
      return;
    }
    const fallback = fallbackRef.current;
    const first = fallback?.querySelector<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    );
    (first ?? fallback)?.focus();
  }, [floating, open]);
  return { addButtonRef, fallbackRef };
}
