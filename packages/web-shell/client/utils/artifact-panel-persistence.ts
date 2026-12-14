/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ArtifactPanelTab } from '../components/artifacts/ArtifactPanel';
import type { TurnOutputFileChange } from '../components/artifacts/TurnOutputs';

export const DRAFT_PANEL_KEY_PREFIX = 'draft\0';
export const MAX_ARTIFACT_PANEL_SESSION_STATES = 20;
export const RIGHT_PANEL_STATE_STORAGE_KEY =
  'qwen-code-web-shell-right-panel-state';
export const EXPLANATION_TAB_ID_PREFIX = 'explainer:';

export interface ArtifactPanelPersistedState {
  open: boolean;
  activeTabId: string | null;
  tabs: PersistedArtifactPanelTab[];
}

export type PersistedArtifactPanelTab =
  | Extract<ArtifactPanelTab, { kind: 'files' }>
  | Extract<ArtifactPanelTab, { kind: 'web_preview' }>
  | Omit<Extract<ArtifactPanelTab, { kind: 'turn_calls' }>, 'promptLabel'>
  | Pick<
      Extract<ArtifactPanelTab, { kind: 'review' }>,
      | 'id'
      | 'kind'
      | 'title'
      | 'workspaceCwd'
      | 'workspaceId'
      | 'selectedPath'
      | 'sourceTurnId'
      | 'sourceSessionId'
      | 'sourceToolCallIds'
    >
  | Pick<
      Extract<ArtifactPanelTab, { kind: 'file' }>,
      | 'id'
      | 'kind'
      | 'title'
      | 'workspacePath'
      | 'workspaceCwd'
      | 'workspaceId'
      | 'previewMimeType'
      | 'previewOnly'
      | 'sourcePreview'
      | 'attachmentId'
      | 'sourceSessionId'
    >
  | Pick<
      Extract<ArtifactPanelTab, { kind: 'artifact' }>,
      | 'id'
      | 'kind'
      | 'title'
      | 'artifactId'
      | 'workspaceCwd'
      | 'workspaceId'
      | 'sourceSessionId'
    >
  | {
      id: string;
      kind: 'scheduled_task';
      title: string;
      toolCallId: string;
      taskId?: string;
      taskScope?: 'durable' | 'session';
      taskSource?: 'cron' | 'wakeup';
      sourceSessionId?: string;
      workspaceCwd?: string;
      workspaceId?: string;
    }
  | Pick<
      Extract<ArtifactPanelTab, { kind: 'image' }>,
      'id' | 'kind' | 'title' | 'alt' | 'source'
    >
  | Pick<
      Extract<ArtifactPanelTab, { kind: 'subagent' }>,
      'id' | 'kind' | 'title' | 'sessionId' | 'rootToolCallId' | 'workspaceCwd'
    >
  | {
      id: string;
      kind: 'monitor' | 'shell';
      title: string;
      taskId: string;
      sessionId?: string;
    }
  | Pick<
      Extract<ArtifactPanelTab, { kind: 'side_task' }>,
      'id' | 'kind' | 'title' | 'sessionId' | 'parentSessionId' | 'workspaceCwd'
    >
  | Pick<
      Extract<ArtifactPanelTab, { kind: 'terminal' }>,
      'id' | 'kind' | 'title' | 'workspaceCwd'
    >
  | Pick<
      Extract<ArtifactPanelTab, { kind: 'trajectory' }>,
      'id' | 'kind' | 'title' | 'sessionId'
    >
  | Pick<
      Extract<ArtifactPanelTab, { kind: 'change_overview' }>,
      'id' | 'kind' | 'title' | 'workspaceCwd' | 'workspaceId' | 'sessionId'
    >
  | Pick<
      Extract<ArtifactPanelTab, { kind: 'token_usage' }>,
      'id' | 'kind' | 'title' | 'sessionId' | 'closeWithPane'
    >
  | Pick<
      Extract<ArtifactPanelTab, { kind: 'context_usage' }>,
      'id' | 'kind' | 'title' | 'sessionId' | 'closeWithPane'
    >
  | Pick<
      Extract<ArtifactPanelTab, { kind: 'workflow' }>,
      'id' | 'kind' | 'title' | 'sessionId'
    >
  | Pick<
      Extract<ArtifactPanelTab, { kind: 'artifacts' }>,
      'id' | 'kind' | 'title' | 'sessionId'
    >;

export function parsePersistedArtifactPanelTab(
  value: unknown,
): PersistedArtifactPanelTab | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const tab = value as Record<string, unknown>;
  if (typeof tab['id'] !== 'string' || typeof tab['title'] !== 'string') return;
  const optionalStrings = [
    'workspaceCwd',
    'workspaceId',
    'selectedPath',
    'sourceTurnId',
    'sourceSessionId',
    'workspacePath',
    'previewMimeType',
    'attachmentId',
    'artifactId',
    'toolCallId',
    'alt',
    'sessionId',
    'rootToolCallId',
    'taskId',
    'taskScope',
    'taskSource',
    'parentSessionId',
    'recordId',
    'promptId',
  ];
  if (
    optionalStrings.some(
      (key) => tab[key] !== undefined && typeof tab[key] !== 'string',
    ) ||
    (tab['sourcePreview'] !== undefined &&
      typeof tab['sourcePreview'] !== 'boolean') ||
    (tab['previewOnly'] !== undefined &&
      typeof tab['previewOnly'] !== 'boolean') ||
    (tab['closeWithPane'] !== undefined &&
      typeof tab['closeWithPane'] !== 'boolean') ||
    (tab['sourceToolCallIds'] !== undefined &&
      (!Array.isArray(tab['sourceToolCallIds']) ||
        !tab['sourceToolCallIds'].every((id) => typeof id === 'string')))
  ) {
    return;
  }
  const common = { id: tab['id'], title: tab['title'] };
  switch (tab['kind']) {
    case 'files':
      if (typeof tab['workspaceCwd'] !== 'string' || !tab['workspaceCwd'])
        return;
      return {
        ...common,
        kind: 'files',
        workspaceCwd: tab['workspaceCwd'],
        workspaceId: tab['workspaceId'] as string | undefined,
      };
    case 'turn_calls':
      if (
        tab['id'] !== 'turn_calls' ||
        typeof tab['turnId'] !== 'string' ||
        (!tab['recordId'] && !tab['promptId'])
      )
        return;
      return {
        ...common,
        id: 'turn_calls',
        kind: 'turn_calls',
        turnId: tab['turnId'],
        recordId: tab['recordId'] as string | undefined,
        promptId: tab['promptId'] as string | undefined,
      };
    case 'review':
      return {
        ...common,
        kind: 'review',
        workspaceCwd: tab['workspaceCwd'],
        workspaceId: tab['workspaceId'],
        selectedPath: tab['selectedPath'],
        sourceTurnId: tab['sourceTurnId'],
        sourceSessionId: tab['sourceSessionId'],
        sourceToolCallIds: tab['sourceToolCallIds'],
      } as PersistedArtifactPanelTab;
    case 'file':
      if (typeof tab['workspacePath'] !== 'string') return;
      return {
        ...common,
        kind: 'file',
        workspacePath: tab['workspacePath'],
        workspaceCwd: tab['workspaceCwd'],
        workspaceId: tab['workspaceId'],
        previewMimeType: tab['previewMimeType'],
        previewOnly: tab['previewOnly'],
        sourcePreview: tab['sourcePreview'],
        attachmentId: tab['attachmentId'],
        sourceSessionId: tab['sourceSessionId'],
      } as PersistedArtifactPanelTab;
    case 'artifact':
      if (typeof tab['artifactId'] !== 'string') return;
      return {
        ...common,
        kind: 'artifact',
        artifactId: tab['artifactId'],
        workspaceCwd: tab['workspaceCwd'],
        workspaceId: tab['workspaceId'],
        sourceSessionId: tab['sourceSessionId'],
      } as PersistedArtifactPanelTab;
    case 'scheduled_task':
      if (
        typeof tab['toolCallId'] !== 'string' ||
        (tab['taskScope'] !== undefined &&
          tab['taskScope'] !== 'durable' &&
          tab['taskScope'] !== 'session') ||
        (tab['taskSource'] !== undefined &&
          tab['taskSource'] !== 'cron' &&
          tab['taskSource'] !== 'wakeup')
      )
        return;
      return {
        ...common,
        kind: 'scheduled_task',
        toolCallId: tab['toolCallId'],
        taskId: tab['taskId'],
        taskScope: tab['taskScope'],
        ...(tab['taskSource'] !== undefined
          ? { taskSource: tab['taskSource'] }
          : {}),
        sourceSessionId: tab['sourceSessionId'],
        workspaceCwd: tab['workspaceCwd'],
        workspaceId: tab['workspaceId'],
      } as PersistedArtifactPanelTab;
    case 'image': {
      const source = tab['source'];
      if (
        !source ||
        typeof source !== 'object' ||
        Array.isArray(source) ||
        (source as Record<string, unknown>)['kind'] !== 'attachment' ||
        typeof (source as Record<string, unknown>)['attachmentId'] !==
          'string' ||
        ((source as Record<string, unknown>)['sessionId'] !== undefined &&
          typeof (source as Record<string, unknown>)['sessionId'] !== 'string')
      ) {
        return;
      }
      const attachmentSource = source as Record<string, unknown>;
      return {
        ...common,
        kind: 'image',
        alt: tab['alt'],
        source: {
          kind: 'attachment',
          attachmentId: attachmentSource['attachmentId'],
          sessionId: attachmentSource['sessionId'],
        },
      } as PersistedArtifactPanelTab;
    }
    case 'subagent':
      if (
        typeof tab['sessionId'] !== 'string' ||
        typeof tab['rootToolCallId'] !== 'string'
      ) {
        return;
      }
      return {
        ...common,
        kind: 'subagent',
        sessionId: tab['sessionId'],
        rootToolCallId: tab['rootToolCallId'],
        workspaceCwd: tab['workspaceCwd'],
      } as PersistedArtifactPanelTab;
    case 'monitor':
    case 'shell':
      if (typeof tab['taskId'] !== 'string') return;
      return {
        ...common,
        kind: tab['kind'],
        taskId: tab['taskId'],
        sessionId: tab['sessionId'],
      } as PersistedArtifactPanelTab;
    case 'side_task':
      if (
        typeof tab['sessionId'] !== 'string' ||
        typeof tab['parentSessionId'] !== 'string'
      ) {
        return;
      }
      return {
        ...common,
        kind: 'side_task',
        sessionId: tab['sessionId'],
        parentSessionId: tab['parentSessionId'],
        workspaceCwd: tab['workspaceCwd'],
      } as PersistedArtifactPanelTab;
    case 'web_preview':
      if (
        typeof tab['url'] !== 'string' ||
        (tab['viewport'] !== 'desktop' && tab['viewport'] !== 'mobile')
      ) {
        return;
      }
      return {
        ...common,
        kind: 'web_preview',
        url: tab['url'],
        viewport: tab['viewport'],
      };
    case 'terminal':
      return {
        ...common,
        kind: 'terminal',
        workspaceCwd: tab['workspaceCwd'],
      } as PersistedArtifactPanelTab;
    case 'trajectory':
      if (typeof tab['sessionId'] !== 'string') return;
      return {
        ...common,
        kind: 'trajectory',
        sessionId: tab['sessionId'],
      } as PersistedArtifactPanelTab;
    case 'change_overview':
      if (typeof tab['workspaceCwd'] !== 'string') return;
      return {
        ...common,
        kind: 'change_overview',
        workspaceCwd: tab['workspaceCwd'],
        ...(typeof tab['workspaceId'] === 'string'
          ? { workspaceId: tab['workspaceId'] }
          : {}),
        sessionId: tab['sessionId'],
      } as PersistedArtifactPanelTab;
    case 'token_usage':
    case 'context_usage':
      if (typeof tab['sessionId'] !== 'string') return;
      return {
        ...common,
        kind: tab['kind'],
        sessionId: tab['sessionId'],
        closeWithPane: tab['closeWithPane'],
      } as PersistedArtifactPanelTab;
    case 'workflow':
      return {
        ...common,
        kind: 'workflow',
        sessionId: tab['sessionId'],
      } as PersistedArtifactPanelTab;
    case 'artifacts':
      return {
        ...common,
        kind: 'artifacts',
        sessionId: tab['sessionId'],
      } as PersistedArtifactPanelTab;
    default:
      return;
  }
}

// localStorage holds only stable lookup keys. Runtime snapshots, transcript
// content, Blobs, data URLs and live actions are rebuilt after session load.
export function serializeArtifactPanelTabs(
  tabs: readonly ArtifactPanelTab[],
): PersistedArtifactPanelTab[] {
  return tabs.flatMap((tab): PersistedArtifactPanelTab[] => {
    const { id, title } = tab;
    switch (tab.kind) {
      case 'files':
        return [tab];
      case 'web_preview':
        return [
          { id, title, kind: tab.kind, url: tab.url, viewport: tab.viewport },
        ];
      case 'source':
      case 'explainer':
        return [];
      case 'turn_calls':
        // Projection-local turn IDs can identify a different turn after reload.
        if (!tab.recordId && !tab.promptId) return [];
        return [
          {
            id: tab.id,
            title,
            kind: tab.kind,
            turnId: tab.turnId,
            recordId: tab.recordId,
            promptId: tab.promptId,
          },
        ];
      case 'review':
        return [
          {
            id,
            kind: tab.kind,
            title,
            workspaceCwd: tab.workspaceCwd,
            workspaceId: tab.workspaceId,
            selectedPath: tab.selectedPath,
            sourceTurnId: tab.sourceTurnId,
            sourceSessionId: tab.sourceSessionId,
            sourceToolCallIds: tab.sourceToolCallIds,
          },
        ];
      case 'file':
        return tab.previewOnly && !tab.attachmentId
          ? []
          : [
              {
                id,
                kind: tab.kind,
                title,
                workspacePath: tab.workspacePath,
                workspaceCwd: tab.workspaceCwd,
                workspaceId: tab.workspaceId,
                previewMimeType: tab.previewMimeType,
                previewOnly: tab.previewOnly,
                sourcePreview: tab.sourcePreview,
                attachmentId: tab.attachmentId,
                sourceSessionId: tab.sourceSessionId,
              },
            ];
      case 'artifact':
        return [
          {
            id,
            kind: tab.kind,
            title,
            artifactId: tab.artifactId,
            workspaceCwd: tab.workspaceCwd,
            workspaceId: tab.workspaceId,
            sourceSessionId: tab.sourceSessionId,
          },
        ];
      case 'scheduled_task': {
        const reference = getScheduledTaskRestoreReference(tab.task);
        return [
          {
            id,
            kind: tab.kind,
            title,
            toolCallId: tab.task.toolCallId,
            taskId: tab.task.id,
            taskScope: tab.task.durable ? 'durable' : 'session',
            ...(reference?.source ? { taskSource: reference.source } : {}),
            sourceSessionId: tab.sourceSessionId,
            workspaceCwd: tab.workspaceCwd,
            workspaceId: tab.workspaceId,
          },
        ];
      }
      case 'image':
        return tab.source
          ? [
              {
                id,
                kind: tab.kind,
                title,
                alt: tab.alt,
                source: tab.source,
              },
            ]
          : [];
      case 'subagent':
        return [
          {
            id,
            kind: tab.kind,
            title,
            sessionId: tab.sessionId,
            rootToolCallId: tab.rootToolCallId,
            workspaceCwd: tab.workspaceCwd,
          },
        ];
      case 'monitor':
      case 'shell':
        return [
          {
            id,
            kind: tab.kind,
            title,
            taskId: tab.task.id,
            sessionId: tab.sessionId,
          },
        ];
      case 'session':
        // A live view of another session; nothing to restore.
        return [];
      case 'side_task':
        return tab.sessionId
          ? [
              {
                id,
                kind: tab.kind,
                title,
                sessionId: tab.sessionId,
                parentSessionId: tab.parentSessionId,
                workspaceCwd: tab.workspaceCwd,
              },
            ]
          : [];
      case 'terminal':
        return [
          {
            id,
            kind: tab.kind,
            title,
            workspaceCwd: tab.workspaceCwd,
          },
        ];
      case 'trajectory':
        return [{ id, kind: tab.kind, title, sessionId: tab.sessionId }];
      case 'token_usage':
      case 'context_usage':
        return tab.sessionId
          ? [
              {
                id,
                kind: tab.kind,
                title,
                sessionId: tab.sessionId,
                closeWithPane: tab.closeWithPane,
              },
            ]
          : [];
      case 'workflow':
        return [{ id, kind: tab.kind, title, sessionId: tab.sessionId }];
      case 'artifacts':
        return [{ id, kind: tab.kind, title, sessionId: tab.sessionId }];
      case 'change_overview':
        // Persist the identity like the neighbouring trajectory/workflow arms;
        // the panel refetches its content from git on mount.
        return [
          {
            id,
            kind: tab.kind,
            title,
            workspaceCwd: tab.workspaceCwd,
            workspaceId: tab.workspaceId,
            sessionId: tab.sessionId,
          },
        ];
      case 'pending': {
        const common = {
          id,
          title,
        };
        switch (tab.targetKind) {
          case 'review':
            return [
              {
                ...common,
                kind: 'review',
                sourceSessionId: tab.sourceSessionId,
                sourceTurnId: tab.sourceTurnId,
                sourceToolCallIds: tab.sourceToolCallIds,
                selectedPath: tab.selectedPath,
                workspaceCwd: tab.workspaceCwd,
                workspaceId: tab.workspaceId,
              },
            ];
          case 'artifact':
            return tab.artifactId
              ? [
                  {
                    ...common,
                    kind: 'artifact',
                    artifactId: tab.artifactId,
                    sourceSessionId: tab.sourceSessionId,
                    workspaceCwd: tab.workspaceCwd,
                    workspaceId: tab.workspaceId,
                  },
                ]
              : [];
          case 'scheduled_task': {
            const reference = getScheduledTaskRestoreReference(tab);
            return tab.toolCallId
              ? [
                  {
                    ...common,
                    kind: 'scheduled_task',
                    sourceSessionId: tab.sourceSessionId,
                    toolCallId: tab.toolCallId,
                    ...(reference
                      ? {
                          taskId: reference.id,
                          taskScope: reference.scope,
                          ...(reference.source
                            ? { taskSource: reference.source }
                            : {}),
                        }
                      : {}),
                    workspaceCwd: tab.workspaceCwd,
                    workspaceId: tab.workspaceId,
                  },
                ]
              : [];
          }
          case 'subagent':
            return tab.rootToolCallId
              ? [
                  {
                    id,
                    kind: 'subagent',
                    title,
                    sessionId: tab.sourceSessionId,
                    rootToolCallId: tab.rootToolCallId,
                    workspaceCwd: tab.workspaceCwd,
                  },
                ]
              : [];
          case 'monitor':
          case 'shell':
            return tab.taskId
              ? [
                  {
                    ...common,
                    kind: tab.targetKind,
                    taskId: tab.taskId,
                    sessionId: tab.sourceSessionId,
                  },
                ]
              : [];
        }
      }
    }
  });
}

export function mergePersistedArtifactPanelTabs(
  tabs: readonly PersistedArtifactPanelTab[],
  retainedTabs: readonly PersistedArtifactPanelTab[],
  previousOrder: readonly PersistedArtifactPanelTab[] = retainedTabs,
): PersistedArtifactPanelTab[] {
  const byId = new Map(retainedTabs.map((tab) => [tab.id, tab]));
  for (const tab of tabs) byId.set(tab.id, tab);
  const merged = previousOrder.flatMap((tab) => {
    const current = byId.get(tab.id);
    if (!current) return [];
    byId.delete(tab.id);
    return [current];
  });
  return [...merged, ...byId.values()];
}

export function findReviewChangesByToolCallIds(
  changesByTurn: ReadonlyMap<string, readonly TurnOutputFileChange[]>,
  toolCallIds: readonly string[] | undefined,
): readonly TurnOutputFileChange[] | undefined {
  if (!toolCallIds?.length) return undefined;
  const ids = new Set(toolCallIds);
  return [...changesByTurn.values()].find((changes) =>
    changes.some((change) => ids.has(change.toolCallId)),
  );
}

export function getEvictedArtifactPanelStateKeys(
  keys: Iterable<string>,
): string[] {
  const entries = [...keys];
  return [false, true].flatMap((draft) =>
    entries
      .filter((key) => key.startsWith(DRAFT_PANEL_KEY_PREFIX) === draft)
      .slice(0, -MAX_ARTIFACT_PANEL_SESSION_STATES),
  );
}

export function normalizePersistedExplanationTab(
  state: ArtifactPanelPersistedState,
): ArtifactPanelPersistedState {
  if (
    !state.activeTabId?.startsWith(EXPLANATION_TAB_ID_PREFIX) ||
    state.tabs.some((tab) => tab.id === state.activeTabId)
  ) {
    return state;
  }
  const activeTabId = state.tabs[0]?.id ?? null;
  return { ...state, activeTabId, open: state.open && activeTabId !== null };
}

export function readStoredArtifactPanelStates(
  key: string,
): Record<string, ArtifactPanelPersistedState> {
  if (typeof window === 'undefined') return {};
  try {
    const stored = window.localStorage.getItem(key);
    if (!stored) return {};
    const parsed = JSON.parse(stored) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const storedStates = { ...(parsed as Record<string, unknown>) };
    if (storedStates['v'] !== undefined && storedStates['v'] !== 1) return {};
    delete storedStates['v'];
    const result: Record<string, ArtifactPanelPersistedState> = {};
    for (const [sessionKey, value] of Object.entries(storedStates)) {
      if (!value || typeof value !== 'object') continue;
      const state = value as Record<string, unknown>;
      if (typeof state['open'] !== 'boolean') continue;
      result[sessionKey] = normalizePersistedExplanationTab({
        open: state['open'],
        activeTabId:
          typeof state['activeTabId'] === 'string'
            ? state['activeTabId']
            : null,
        tabs: Array.isArray(state['tabs'])
          ? state['tabs']
              .map(parsePersistedArtifactPanelTab)
              .filter((tab): tab is PersistedArtifactPanelTab => Boolean(tab))
          : [],
      });
    }
    for (const evictedKey of getEvictedArtifactPanelStateKeys(
      Object.keys(result),
    )) {
      delete result[evictedKey];
    }
    return result;
  } catch {
    // localStorage can be unavailable in private or embedded contexts.
  }
  return {};
}

export function writeStoredArtifactPanelStates(
  key: string,
  states: Record<string, ArtifactPanelPersistedState>,
): void {
  if (typeof window === 'undefined') return;
  try {
    for (const evictedKey of getEvictedArtifactPanelStateKeys(
      Object.keys(states),
    )) {
      delete states[evictedKey];
    }
    window.localStorage.setItem(key, JSON.stringify({ v: 1, ...states }));
  } catch (error) {
    console.warn('[web-shell] failed to persist right panel state:', error);
  }
}

export interface ScheduledTaskRestoreReference {
  id: string;
  scope: 'durable' | 'session';
  source?: 'cron' | 'wakeup';
}

export function getScheduledTaskRestoreReference(tab: {
  toolCallId?: string;
  taskId?: unknown;
  taskScope?: unknown;
  taskSource?: unknown;
}): ScheduledTaskRestoreReference | undefined {
  const qualified = /^scheduled:session:(cron|wakeup):(.+)$/u.exec(
    tab.toolCallId ?? '',
  );
  const source =
    tab.taskSource === 'cron' || tab.taskSource === 'wakeup'
      ? tab.taskSource
      : (qualified?.[1] as 'cron' | 'wakeup' | undefined);
  if (
    typeof tab.taskId === 'string' &&
    tab.taskId &&
    (tab.taskScope === 'durable' || tab.taskScope === 'session')
  ) {
    return {
      id: tab.taskId,
      scope: tab.taskScope,
      ...(tab.taskScope === 'session' && source ? { source } : {}),
    };
  }
  if (qualified?.[1] && qualified[2]) {
    return {
      id: qualified[2],
      scope: 'session',
      source: qualified[1] as 'cron' | 'wakeup',
    };
  }
  const legacy = /^scheduled:(durable|session):(.+)$/u.exec(
    tab.toolCallId ?? '',
  );
  return legacy?.[1] && legacy[2]
    ? { id: legacy[2], scope: legacy[1] as 'durable' | 'session' }
    : undefined;
}
