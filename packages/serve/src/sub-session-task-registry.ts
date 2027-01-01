/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { OutgoingSubSessionTaskState } from '@qwen-code/acp-protocol/child/families/sub-sessions.js';
import type { BridgeBackgroundNotification } from '@qwen-code/acp-bridge/bridgeTypes';
import { atomicWriteFileSync } from '@qwen-code/qwen-code-core/utils/atomicFileWrite.js';
import { openSyncNoFollow } from '@qwen-code/qwen-code-core/utils/no-follow-open.js';
import { normalizeSessionIdForLookup } from './support/config/session-id.js';

const REGISTRY_VERSION = 1;
const SAFE_WORKSPACE_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const PARENT_FILE_PATTERN = /^[0-9a-f]{64}\.json$/;
const MAX_ID_CHARS = 512;
const MAX_SESSION_ID_CHARS = 4096;
const MAX_PATH_CHARS = 4096;
const MAX_LABEL_CHARS = 512;
const MAX_LINK_CHARS = 256;
const MAX_WORKSPACE_ID_CHARS = 128;
const MAX_GENERATION_CHARS = 256;
const MAX_RECORD_ID_CHARS = 128;
const MAX_DISPLAY_TEXT_CHARS = 8192;
const MAX_MODEL_TEXT_CHARS = 32_768;
const MAX_SENT_MESSAGE_CONTEXT_CHARS = 65_536;
const MAX_TOOL_USE_ID_CHARS = 512;

export const MAX_PERSISTED_SUB_SESSION_TASKS = 64;
export const MAX_PERSISTED_SUB_SESSION_NOTIFICATIONS = 20;
export const MAX_PERSISTED_SUB_SESSION_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_PERSISTED_SUB_SESSION_NOTIFICATION_BYTES = 512 * 1024;

export type {
  OutgoingSubSessionStatus,
  OutgoingSubSessionTrackingStatus,
} from '@qwen-code/acp-protocol/child/families/sub-sessions.js';

/** A launch its caller's page lists until the target's turn settles. */
export interface OutgoingSubSessionTask extends OutgoingSubSessionTaskState {
  /** The completion's task id: the session id, or `<session>:<prompt>`. */
  id: string;
  /** A person sent it from the caller's page, not the caller's model. */
  byPerson: boolean;
}

export interface PersistedSubSessionTask extends OutgoingSubSessionTask {
  recordId: string;
  ownerInstanceId: string;
}

export interface SubSessionTaskTarget {
  sessionId: string;
  workspaceCwd: string;
  daemonLink?: string;
  workspaceId?: string;
  workspaceGeneration?: string;
  managedWorkspaceId?: string;
  managedWorkspaceDisplayName?: string;
  managedTurnId?: string;
}

export interface PersistedSubSessionNotification {
  recordId: string;
  taskId: string;
  target: SubSessionTaskTarget;
  notification: BridgeBackgroundNotification;
  createdAt: number;
}

export interface SubSessionParentSnapshot {
  tasks: PersistedSubSessionTask[];
  pendingNotifications: PersistedSubSessionNotification[];
}

export interface RecoveredPendingNotification {
  parentSessionId: string;
  pending: PersistedSubSessionNotification;
}

export interface SubSessionTaskRegistry {
  readonly instanceId: string;
  readonly workspaceId: string;
  readonly workspaceCwd: string;
  loadParent(parentSessionId: string): SubSessionParentSnapshot;
  saveTasks(
    parentSessionId: string,
    tasks: readonly PersistedSubSessionTask[],
  ): void;
  recordSettled(
    parentSessionId: string,
    tasks: readonly PersistedSubSessionTask[],
    pending?: PersistedSubSessionNotification,
  ): void;
  recordPendingNotification(
    parentSessionId: string,
    pending: PersistedSubSessionNotification,
  ): void;
  acknowledgePendingNotification(
    parentSessionId: string,
    recordId: string,
    taskId: string,
  ): boolean;
  hasPendingNotification(
    parentSessionId: string,
    recordId: string,
    taskId: string,
  ): boolean;
  recoverWorkspace(): RecoveredPendingNotification[];
}

export interface SubSessionTaskRegistryOptions {
  runtimeBaseDir: string;
  workspaceCwd: string;
  /** Stable local workspace identity; defaults to the workspace cwd hash. */
  workspaceId?: string;
  instanceId?: string;
  maxTasks?: number;
  maxPendingNotifications?: number;
  maxFileBytes?: number;
  onWarning?: (message: string) => void;
}

interface ParentState {
  parentSessionId: string;
  tasks: PersistedSubSessionTask[];
  pendingNotifications: PersistedSubSessionNotification[];
}

interface ParsedParentFile {
  parentSessionId: string;
  state: ParentState;
  changed: boolean;
}

interface BoundsResult {
  tasks: PersistedSubSessionTask[];
  pendingNotifications: PersistedSubSessionNotification[];
  changed: boolean;
  serialized: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringWithin(value: unknown, max: number): value is string {
  return (
    typeof value === 'string' && value.length <= max && !value.includes('\0')
  );
}

function isNonEmptyStringWithin(value: unknown, max: number): value is string {
  return isStringWithin(value, max) && value.length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isFreshTimestamp(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0;
}

function workspaceIdentity(workspaceCwd: string, workspaceId?: string): string {
  if (workspaceId !== undefined) {
    if (
      SAFE_WORKSPACE_ID_PATTERN.test(workspaceId) &&
      !workspaceId.includes('..')
    ) {
      return workspaceId;
    }
    return createHash('sha256').update(workspaceId).digest('hex').slice(0, 16);
  }
  // Same 16-hex-char derivation as hashDaemonWorkspace in core telemetry.
  return createHash('sha256').update(workspaceCwd).digest('hex').slice(0, 16);
}

function parentFileKey(parentSessionId: string): string {
  return createHash('sha256').update(parentSessionId).digest('hex');
}

function currentUid(): number | undefined {
  return typeof process.geteuid === 'function' ? process.geteuid() : undefined;
}

function isOwnedByCurrentUser(stat: fs.Stats): boolean {
  const uid = currentUid();
  return uid === undefined || stat.uid === uid;
}

function copyTarget(target: SubSessionTaskTarget): SubSessionTaskTarget {
  return {
    sessionId: target.sessionId,
    workspaceCwd: target.workspaceCwd,
    ...(target.daemonLink !== undefined
      ? { daemonLink: target.daemonLink }
      : {}),
    ...(target.workspaceId !== undefined
      ? { workspaceId: target.workspaceId }
      : {}),
    ...(target.workspaceGeneration !== undefined
      ? { workspaceGeneration: target.workspaceGeneration }
      : {}),
    ...(target.managedWorkspaceId !== undefined
      ? { managedWorkspaceId: target.managedWorkspaceId }
      : {}),
    ...(target.managedWorkspaceDisplayName !== undefined
      ? { managedWorkspaceDisplayName: target.managedWorkspaceDisplayName }
      : {}),
    ...(target.managedTurnId !== undefined
      ? { managedTurnId: target.managedTurnId }
      : {}),
  };
}

function copyTask(task: PersistedSubSessionTask): PersistedSubSessionTask {
  return {
    id: task.id,
    sessionId: task.sessionId,
    workspaceCwd: task.workspaceCwd,
    label: task.label,
    status: task.status,
    startTime: task.startTime,
    ...(task.endTime !== undefined ? { endTime: task.endTime } : {}),
    byPerson: task.byPerson,
    waitingForInput: task.waitingForInput,
    ...(task.trackingStatus !== undefined
      ? { trackingStatus: task.trackingStatus }
      : {}),
    ...(task.daemonLink !== undefined ? { daemonLink: task.daemonLink } : {}),
    ...(task.workspaceId !== undefined
      ? { workspaceId: task.workspaceId }
      : {}),
    ...(task.workspaceGeneration !== undefined
      ? { workspaceGeneration: task.workspaceGeneration }
      : {}),
    ...(task.managedWorkspaceId !== undefined
      ? { managedWorkspaceId: task.managedWorkspaceId }
      : {}),
    ...(task.managedWorkspaceDisplayName !== undefined
      ? { managedWorkspaceDisplayName: task.managedWorkspaceDisplayName }
      : {}),
    ...(task.managedTurnId !== undefined
      ? { managedTurnId: task.managedTurnId }
      : {}),
    ...(task.lostContact !== undefined
      ? { lostContact: task.lostContact }
      : {}),
    recordId: task.recordId,
    ownerInstanceId: task.ownerInstanceId,
  };
}

function copyNotification(
  notification: BridgeBackgroundNotification,
): BridgeBackgroundNotification {
  return {
    displayText: notification.displayText,
    modelText: notification.modelText,
    taskId: notification.taskId,
    status: notification.status,
    kind: notification.kind,
    ...(notification.toolUseId !== undefined
      ? { toolUseId: notification.toolUseId }
      : {}),
    ...(notification.label !== undefined ? { label: notification.label } : {}),
    ...(notification.fromSession !== undefined
      ? { fromSession: { ...notification.fromSession } }
      : {}),
    ...(notification.sentMessageContext !== undefined
      ? { sentMessageContext: notification.sentMessageContext }
      : {}),
  };
}

function copyPending(
  pending: PersistedSubSessionNotification,
): PersistedSubSessionNotification {
  return {
    recordId: pending.recordId,
    taskId: pending.taskId,
    target: copyTarget(pending.target),
    notification: copyNotification(pending.notification),
    createdAt: pending.createdAt,
  };
}

function sameTarget(
  target: SubSessionTaskTarget,
  task: OutgoingSubSessionTask,
): boolean {
  return (
    target.sessionId === task.sessionId &&
    target.workspaceCwd === task.workspaceCwd &&
    target.daemonLink === task.daemonLink &&
    target.workspaceId === task.workspaceId &&
    target.workspaceGeneration === task.workspaceGeneration &&
    target.managedWorkspaceId === task.managedWorkspaceId &&
    target.managedTurnId === task.managedTurnId
  );
}

function parseTarget(raw: unknown): SubSessionTaskTarget | undefined {
  if (!isRecord(raw)) return undefined;
  const sessionId = raw['sessionId'];
  const workspaceCwd = raw['workspaceCwd'];
  if (
    !isNonEmptyStringWithin(sessionId, MAX_SESSION_ID_CHARS) ||
    !isNonEmptyStringWithin(workspaceCwd, MAX_PATH_CHARS)
  ) {
    return undefined;
  }
  const daemonLink = raw['daemonLink'];
  const workspaceId = raw['workspaceId'];
  const workspaceGeneration = raw['workspaceGeneration'];
  const managedWorkspaceId = raw['managedWorkspaceId'];
  const managedWorkspaceDisplayName = raw['managedWorkspaceDisplayName'];
  const managedTurnId = raw['managedTurnId'];
  if (
    (daemonLink !== undefined &&
      !isNonEmptyStringWithin(daemonLink, MAX_LINK_CHARS)) ||
    (workspaceId !== undefined &&
      !isNonEmptyStringWithin(workspaceId, MAX_WORKSPACE_ID_CHARS)) ||
    (workspaceGeneration !== undefined &&
      !isNonEmptyStringWithin(workspaceGeneration, MAX_GENERATION_CHARS)) ||
    (managedWorkspaceId !== undefined &&
      !isNonEmptyStringWithin(managedWorkspaceId, MAX_WORKSPACE_ID_CHARS)) ||
    (managedWorkspaceDisplayName !== undefined &&
      !isNonEmptyStringWithin(managedWorkspaceDisplayName, MAX_LABEL_CHARS)) ||
    (managedTurnId !== undefined &&
      !isNonEmptyStringWithin(managedTurnId, MAX_SESSION_ID_CHARS))
  ) {
    return undefined;
  }
  return copyTarget({
    sessionId,
    workspaceCwd,
    ...(daemonLink !== undefined ? { daemonLink } : {}),
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    ...(workspaceGeneration !== undefined ? { workspaceGeneration } : {}),
    ...(managedWorkspaceId !== undefined ? { managedWorkspaceId } : {}),
    ...(managedWorkspaceDisplayName !== undefined
      ? { managedWorkspaceDisplayName }
      : {}),
    ...(managedTurnId !== undefined ? { managedTurnId } : {}),
  });
}

function parseNotification(
  raw: unknown,
): BridgeBackgroundNotification | undefined {
  if (!isRecord(raw)) return undefined;
  const displayText = raw['displayText'];
  const modelText = raw['modelText'];
  const taskId = raw['taskId'];
  const status = raw['status'];
  const kind = raw['kind'];
  if (
    !isStringWithin(displayText, MAX_DISPLAY_TEXT_CHARS) ||
    !isStringWithin(modelText, MAX_MODEL_TEXT_CHARS) ||
    !isNonEmptyStringWithin(taskId, MAX_ID_CHARS) ||
    (status !== 'completed' && status !== 'failed' && status !== 'cancelled') ||
    kind !== 'agent'
  ) {
    return undefined;
  }
  const toolUseId = raw['toolUseId'];
  const label = raw['label'];
  const fromSession = raw['fromSession'];
  const sentMessageContext = raw['sentMessageContext'];
  if (
    (toolUseId !== undefined &&
      !isNonEmptyStringWithin(toolUseId, MAX_TOOL_USE_ID_CHARS)) ||
    (label !== undefined && !isNonEmptyStringWithin(label, MAX_LABEL_CHARS)) ||
    (sentMessageContext !== undefined &&
      !isStringWithin(sentMessageContext, MAX_SENT_MESSAGE_CONTEXT_CHARS))
  ) {
    return undefined;
  }
  let parsedFromSession:
    | BridgeBackgroundNotification['fromSession']
    | undefined;
  if (fromSession !== undefined) {
    if (
      !isRecord(fromSession) ||
      !isNonEmptyStringWithin(fromSession['sessionId'], MAX_SESSION_ID_CHARS) ||
      !isNonEmptyStringWithin(fromSession['workspaceCwd'], MAX_PATH_CHARS)
    ) {
      return undefined;
    }
    parsedFromSession = {
      sessionId: fromSession['sessionId'],
      workspaceCwd: fromSession['workspaceCwd'],
    };
  }
  return copyNotification({
    displayText,
    modelText,
    taskId,
    status,
    kind,
    ...(toolUseId !== undefined ? { toolUseId } : {}),
    ...(label !== undefined ? { label } : {}),
    ...(parsedFromSession !== undefined
      ? { fromSession: parsedFromSession }
      : {}),
    ...(sentMessageContext !== undefined ? { sentMessageContext } : {}),
  });
}

function parsePending(
  raw: unknown,
): PersistedSubSessionNotification | undefined {
  if (!isRecord(raw)) return undefined;
  const recordId = raw['recordId'];
  const taskId = raw['taskId'];
  const createdAt = raw['createdAt'];
  const target = parseTarget(raw['target']);
  const notification = parseNotification(raw['notification']);
  if (
    !isNonEmptyStringWithin(recordId, MAX_RECORD_ID_CHARS) ||
    !isNonEmptyStringWithin(taskId, MAX_ID_CHARS) ||
    !isFreshTimestamp(createdAt) ||
    !target ||
    !notification ||
    notification.taskId !== taskId
  ) {
    return undefined;
  }
  const pending: PersistedSubSessionNotification = {
    recordId,
    taskId,
    target,
    notification,
    createdAt,
  };
  if (
    Buffer.byteLength(JSON.stringify(pending), 'utf8') >
    MAX_PERSISTED_SUB_SESSION_NOTIFICATION_BYTES
  ) {
    return undefined;
  }
  return pending;
}

function parseTask(raw: unknown): PersistedSubSessionTask | undefined {
  if (!isRecord(raw)) return undefined;
  const recordId = raw['recordId'];
  const ownerInstanceId = raw['ownerInstanceId'];
  const id = raw['id'];
  const sessionId = raw['sessionId'];
  const workspaceCwd = raw['workspaceCwd'];
  const label = raw['label'];
  const status = raw['status'];
  const startTime = raw['startTime'];
  const endTime = raw['endTime'];
  const byPerson = raw['byPerson'];
  const waitingForInput = raw['waitingForInput'];
  const trackingStatus = raw['trackingStatus'];
  const daemonLink = raw['daemonLink'];
  const workspaceId = raw['workspaceId'];
  const workspaceGeneration = raw['workspaceGeneration'];
  const managedWorkspaceId = raw['managedWorkspaceId'];
  const managedWorkspaceDisplayName = raw['managedWorkspaceDisplayName'];
  const managedTurnId = raw['managedTurnId'];
  const lostContact = raw['lostContact'];
  if (
    !isNonEmptyStringWithin(recordId, MAX_RECORD_ID_CHARS) ||
    !isNonEmptyStringWithin(ownerInstanceId, MAX_RECORD_ID_CHARS) ||
    !isNonEmptyStringWithin(id, MAX_ID_CHARS) ||
    !isNonEmptyStringWithin(sessionId, MAX_SESSION_ID_CHARS) ||
    !isNonEmptyStringWithin(workspaceCwd, MAX_PATH_CHARS) ||
    !isStringWithin(label, MAX_LABEL_CHARS) ||
    (status !== 'running' &&
      status !== 'completed' &&
      status !== 'failed' &&
      status !== 'cancelled' &&
      status !== 'interrupted') ||
    !isFreshTimestamp(startTime) ||
    (endTime !== undefined && !isFreshTimestamp(endTime)) ||
    typeof byPerson !== 'boolean' ||
    typeof waitingForInput !== 'boolean' ||
    (trackingStatus !== undefined &&
      trackingStatus !== 'no-progress' &&
      trackingStatus !== 'lost-contact') ||
    (daemonLink !== undefined &&
      !isNonEmptyStringWithin(daemonLink, MAX_LINK_CHARS)) ||
    (workspaceId !== undefined &&
      !isNonEmptyStringWithin(workspaceId, MAX_WORKSPACE_ID_CHARS)) ||
    (workspaceGeneration !== undefined &&
      !isNonEmptyStringWithin(workspaceGeneration, MAX_GENERATION_CHARS)) ||
    (managedWorkspaceId !== undefined &&
      !isNonEmptyStringWithin(managedWorkspaceId, MAX_WORKSPACE_ID_CHARS)) ||
    (managedWorkspaceDisplayName !== undefined &&
      !isNonEmptyStringWithin(managedWorkspaceDisplayName, MAX_LABEL_CHARS)) ||
    (managedTurnId !== undefined &&
      !isNonEmptyStringWithin(managedTurnId, MAX_SESSION_ID_CHARS)) ||
    (lostContact !== undefined && typeof lostContact !== 'boolean')
  ) {
    return undefined;
  }
  return {
    id,
    sessionId,
    workspaceCwd,
    label,
    status,
    startTime,
    ...(endTime !== undefined ? { endTime } : {}),
    byPerson,
    waitingForInput,
    ...(trackingStatus !== undefined ? { trackingStatus } : {}),
    ...(daemonLink !== undefined ? { daemonLink } : {}),
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    ...(workspaceGeneration !== undefined ? { workspaceGeneration } : {}),
    ...(managedWorkspaceId !== undefined ? { managedWorkspaceId } : {}),
    ...(managedWorkspaceDisplayName !== undefined
      ? { managedWorkspaceDisplayName }
      : {}),
    ...(managedTurnId !== undefined ? { managedTurnId } : {}),
    ...(lostContact !== undefined ? { lostContact } : {}),
    recordId,
    ownerInstanceId,
  };
}

export class FileSubSessionTaskRegistry implements SubSessionTaskRegistry {
  readonly instanceId: string;
  readonly workspaceId: string;
  readonly workspaceCwd: string;
  private readonly runtimeBaseDir: string;
  private readonly workspaceDir: string;
  private readonly maxTasks: number;
  private readonly maxPendingNotifications: number;
  private readonly maxFileBytes: number;
  private readonly onWarning: (message: string) => void;
  private readonly states = new Map<string, ParentState>();
  private readonly loadedParents = new Set<string>();

  constructor(options: SubSessionTaskRegistryOptions) {
    this.runtimeBaseDir = path.resolve(options.runtimeBaseDir);
    this.workspaceCwd = options.workspaceCwd;
    this.workspaceId = workspaceIdentity(
      options.workspaceCwd,
      options.workspaceId,
    );
    this.instanceId = options.instanceId ?? randomUUID();
    this.maxTasks = options.maxTasks ?? MAX_PERSISTED_SUB_SESSION_TASKS;
    this.maxPendingNotifications =
      options.maxPendingNotifications ??
      MAX_PERSISTED_SUB_SESSION_NOTIFICATIONS;
    this.maxFileBytes =
      options.maxFileBytes ?? MAX_PERSISTED_SUB_SESSION_FILE_BYTES;
    this.onWarning = options.onWarning ?? (() => {});
    this.workspaceDir = path.join(
      this.runtimeBaseDir,
      'serve',
      'sub-session-tasks',
      this.workspaceId,
    );
  }

  loadParent(parentSessionId: string): SubSessionParentSnapshot {
    const normalized = normalizeSessionIdForLookup(parentSessionId);
    const state = this.loadState(normalized);
    return {
      tasks: state.tasks.map(copyTask),
      pendingNotifications: state.pendingNotifications.map(copyPending),
    };
  }

  saveTasks(
    parentSessionId: string,
    tasks: readonly PersistedSubSessionTask[],
  ): void {
    this.recordSettled(parentSessionId, tasks);
  }

  recordSettled(
    parentSessionId: string,
    tasks: readonly PersistedSubSessionTask[],
    pending?: PersistedSubSessionNotification,
  ): void {
    const normalized = normalizeSessionIdForLookup(parentSessionId);
    const current = this.loadState(normalized);
    const nextPending = current.pendingNotifications.map(copyPending);
    if (pending !== undefined) {
      const parsed = parsePending(pending);
      if (!parsed) {
        this.onWarning(
          `sub-session task registry ignored an invalid pending completion for ${normalized}`,
        );
      } else {
        const index = nextPending.findIndex(
          (entry) => entry.recordId === parsed.recordId,
        );
        if (index === -1) nextPending.push(parsed);
        else nextPending[index] = parsed;
      }
    }
    const nextTasks = tasks.map(copyTask);
    this.commitState(normalized, nextTasks, nextPending);
  }

  recordPendingNotification(
    parentSessionId: string,
    pending: PersistedSubSessionNotification,
  ): void {
    const normalized = normalizeSessionIdForLookup(parentSessionId);
    const current = this.loadState(normalized);
    const parsed = parsePending(pending);
    if (!parsed) {
      this.onWarning(
        `sub-session task registry ignored an invalid pending completion for ${normalized}`,
      );
      return;
    }
    const nextPending = current.pendingNotifications.map(copyPending);
    const index = nextPending.findIndex(
      (entry) => entry.recordId === parsed.recordId,
    );
    if (index === -1) nextPending.push(parsed);
    else nextPending[index] = parsed;
    const nextTasks = current.tasks.map(copyTask);
    const task = nextTasks.find((entry) => entry.recordId === parsed.recordId);
    if (
      task &&
      task.id === parsed.taskId &&
      sameTarget(parsed.target, task) &&
      task.status === 'running'
    ) {
      task.status = parsed.notification.status;
      task.endTime = parsed.createdAt;
      task.waitingForInput = false;
      delete task.trackingStatus;
    }
    this.commitState(normalized, nextTasks, nextPending);
  }

  acknowledgePendingNotification(
    parentSessionId: string,
    recordId: string,
    taskId: string,
  ): boolean {
    const normalized = normalizeSessionIdForLookup(parentSessionId);
    const current = this.loadState(normalized);
    const index = current.pendingNotifications.findIndex(
      (entry) => entry.recordId === recordId && entry.taskId === taskId,
    );
    if (index === -1) return false;
    const nextPending = current.pendingNotifications
      .filter((_, entryIndex) => entryIndex !== index)
      .map(copyPending);
    this.commitState(normalized, current.tasks.map(copyTask), nextPending);
    return true;
  }

  hasPendingNotification(
    parentSessionId: string,
    recordId: string,
    taskId: string,
  ): boolean {
    const normalized = normalizeSessionIdForLookup(parentSessionId);
    const state = this.loadState(normalized);
    return state.pendingNotifications.some(
      (entry) => entry.recordId === recordId && entry.taskId === taskId,
    );
  }

  recoverWorkspace(): RecoveredPendingNotification[] {
    if (!this.ensureWorkspaceDir(false)) return [];
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(this.workspaceDir, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        this.warn(
          `could not scan sub-session task registry ${this.workspaceDir}: ${errorMessage(error)}`,
        );
      }
      return [];
    }
    const recovered: RecoveredPendingNotification[] = [];
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!PARENT_FILE_PATTERN.test(entry.name)) continue;
      if (entry.isSymbolicLink() || !entry.isFile()) {
        this.warn(`ignored non-regular sub-session task file ${entry.name}`);
        continue;
      }
      const filePath = path.join(this.workspaceDir, entry.name);
      const parsed = this.readParsedParentFile(filePath);
      if (!parsed) continue;
      if (`${parentFileKey(parsed.parentSessionId)}.json` !== entry.name) {
        this.warn(
          `ignored sub-session task file with mismatched parent identity ${entry.name}`,
        );
        continue;
      }
      const key = normalizeSessionIdForLookup(parsed.parentSessionId);
      if (!this.loadedParents.has(key)) {
        this.states.set(key, parsed.state);
        this.loadedParents.add(key);
        if (parsed.changed) {
          this.writeState(parsed.parentSessionId, parsed.state);
        }
      }
      const state = this.states.get(key);
      if (!state) continue;
      for (const pending of state.pendingNotifications) {
        recovered.push({
          parentSessionId: state.parentSessionId,
          pending: copyPending(pending),
        });
      }
    }
    return recovered;
  }

  private warn(message: string): void {
    this.onWarning(`qwen serve: ${message}`);
  }

  private filePathFor(parentSessionId: string): string {
    return path.join(
      this.workspaceDir,
      `${parentFileKey(parentSessionId)}.json`,
    );
  }

  private loadState(parentSessionId: string): ParentState {
    const key = normalizeSessionIdForLookup(parentSessionId);
    const cached = this.states.get(key);
    if (cached && this.loadedParents.has(key)) return cached;
    const empty: ParentState = {
      parentSessionId: key,
      tasks: [],
      pendingNotifications: [],
    };
    if (!this.ensureWorkspaceDir(false)) {
      this.states.set(key, empty);
      this.loadedParents.add(key);
      return empty;
    }
    const filePath = this.filePathFor(key);
    const parsed = this.readParsedParentFile(filePath, key);
    if (!parsed) {
      this.states.set(key, empty);
      this.loadedParents.add(key);
      return empty;
    }
    this.states.set(key, parsed.state);
    this.loadedParents.add(key);
    if (parsed.changed) this.writeState(key, parsed.state);
    return parsed.state;
  }

  private readParsedParentFile(
    filePath: string,
    expectedParentSessionId?: string,
  ): ParsedParentFile | null {
    const raw = this.readBoundedFile(filePath);
    if (raw === null) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.warn(`ignored corrupt sub-session task file ${filePath}`);
      return null;
    }
    return this.parseEnvelope(parsed, filePath, expectedParentSessionId);
  }

  private parseEnvelope(
    raw: unknown,
    filePath: string,
    expectedParentSessionId?: string,
  ): ParsedParentFile | null {
    if (!isRecord(raw)) {
      this.warn(`ignored malformed sub-session task file ${filePath}`);
      return null;
    }
    const parentSessionId = raw['parentSessionId'];
    if (
      raw['version'] !== REGISTRY_VERSION ||
      raw['workspaceId'] !== this.workspaceId ||
      raw['workspaceCwd'] !== this.workspaceCwd ||
      !isNonEmptyStringWithin(parentSessionId, MAX_SESSION_ID_CHARS) ||
      (expectedParentSessionId !== undefined &&
        normalizeSessionIdForLookup(parentSessionId) !==
          expectedParentSessionId) ||
      !Array.isArray(raw['tasks']) ||
      !Array.isArray(raw['pendingNotifications'])
    ) {
      this.warn(`ignored invalid sub-session task file ${filePath}`);
      return null;
    }
    const normalizedParent = normalizeSessionIdForLookup(parentSessionId);
    let changed = false;
    const pendingById = new Map<string, PersistedSubSessionNotification>();
    const pendingNotifications: PersistedSubSessionNotification[] = [];
    for (const rawPending of raw['pendingNotifications']) {
      const pending = parsePending(rawPending);
      if (!pending || pendingById.has(pending.recordId)) {
        changed = true;
        continue;
      }
      pendingById.set(pending.recordId, pending);
      pendingNotifications.push(pending);
    }
    const tasks: PersistedSubSessionTask[] = [];
    const taskIdsByRecord = new Set<string>();
    for (const rawTask of raw['tasks']) {
      const parsed = parseTask(rawTask);
      if (!parsed || taskIdsByRecord.has(parsed.recordId)) {
        changed = true;
        continue;
      }
      taskIdsByRecord.add(parsed.recordId);
      tasks.push(parsed);
    }
    // Keep pending entries only when their composite target still matches the
    // task they claim, unless the task itself was trimmed from the bounded list.
    const taskByRecord = new Map(tasks.map((task) => [task.recordId, task]));
    const validPending = pendingNotifications.filter((pending) => {
      const task = taskByRecord.get(pending.recordId);
      if (!task) return true;
      return task.id === pending.taskId && sameTarget(pending.target, task);
    });
    if (validPending.length !== pendingNotifications.length) {
      changed = true;
    }
    const state: ParentState = {
      parentSessionId: normalizedParent,
      tasks,
      pendingNotifications: validPending,
    };
    if (this.migrateGeneration(state, Date.now())) changed = true;
    const bounds = this.boundState(state, false);
    if (
      bounds.changed ||
      bounds.tasks.length !== tasks.length ||
      bounds.pendingNotifications.length !== validPending.length
    ) {
      changed = true;
    }
    return {
      parentSessionId: normalizedParent,
      state: {
        parentSessionId: normalizedParent,
        tasks: bounds.tasks,
        pendingNotifications: bounds.pendingNotifications,
      },
      changed,
    };
  }

  private migrateGeneration(state: ParentState, now: number): boolean {
    const pendingByRecord = new Map(
      state.pendingNotifications.map((pending) => [pending.recordId, pending]),
    );
    let changed = false;
    for (const task of state.tasks) {
      if (task.status !== 'running') continue;
      if (task.ownerInstanceId === this.instanceId) continue;
      const pending = pendingByRecord.get(task.recordId);
      if (
        pending &&
        pending.taskId === task.id &&
        sameTarget(pending.target, task)
      ) {
        task.status = pending.notification.status;
        task.endTime = pending.createdAt;
      } else {
        task.status = 'interrupted';
        task.endTime = now;
      }
      task.waitingForInput = false;
      delete task.trackingStatus;
      changed = true;
    }
    return changed;
  }

  private commitState(
    parentSessionId: string,
    tasks: PersistedSubSessionTask[],
    pendingNotifications: PersistedSubSessionNotification[],
  ): void {
    const state: ParentState = {
      parentSessionId,
      tasks,
      pendingNotifications,
    };
    const bounds = this.boundState(state, true);
    const stored: ParentState = {
      parentSessionId,
      tasks: bounds.tasks,
      pendingNotifications: bounds.pendingNotifications,
    };
    this.states.set(parentSessionId, stored);
    this.loadedParents.add(parentSessionId);
    this.writeState(parentSessionId, stored);
  }

  private boundState(state: ParentState, warn: boolean): BoundsResult {
    const tasks = state.tasks.map(copyTask);
    const pending = state.pendingNotifications.map(copyPending);
    let changed = false;
    while (
      tasks.length > this.maxTasks ||
      pending.length > this.maxPendingNotifications
    ) {
      if (pending.length > this.maxPendingNotifications) {
        pending.shift();
        changed = true;
        continue;
      }
      const settled = tasks.findIndex((task) => task.status !== 'running');
      if (settled === -1) {
        tasks.shift();
      } else {
        tasks.splice(settled, 1);
      }
      changed = true;
    }
    const serialize = (): string =>
      JSON.stringify({
        version: REGISTRY_VERSION,
        workspaceId: this.workspaceId,
        workspaceCwd: this.workspaceCwd,
        parentSessionId: state.parentSessionId,
        tasks,
        pendingNotifications: pending,
      });
    let serialized = serialize();
    while (
      Buffer.byteLength(serialized, 'utf8') > this.maxFileBytes &&
      (pending.length > 0 || tasks.length > 0)
    ) {
      if (pending.length > 0) pending.shift();
      else tasks.shift();
      changed = true;
      serialized = serialize();
    }
    if (warn && changed) {
      this.warn(
        `trimmed sub-session task registry for parent ${state.parentSessionId} to its bounded size`,
      );
    }
    return {
      tasks,
      pendingNotifications: pending,
      changed,
      serialized,
    };
  }

  private writeState(parentSessionId: string, state: ParentState): void {
    if (!this.ensureWorkspaceDir(true)) return;
    const bounds = this.boundState(state, true);
    const filePath = this.filePathFor(parentSessionId);
    try {
      try {
        const stat = fs.lstatSync(filePath);
        if (
          stat.isSymbolicLink() ||
          !stat.isFile() ||
          !isOwnedByCurrentUser(stat)
        ) {
          this.warn(
            `refused to overwrite non-regular registry file ${filePath}`,
          );
          return;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      atomicWriteFileSync(filePath, bounds.serialized, {
        mode: 0o600,
        forceMode: true,
        noFollow: true,
      });
    } catch (error) {
      this.warn(
        `could not write sub-session task registry ${filePath}: ${errorMessage(error)}`,
      );
    }
  }

  private ensureWorkspaceDir(create: boolean): boolean {
    try {
      if (!fs.existsSync(this.workspaceDir)) {
        if (!create) return false;
        fs.mkdirSync(this.workspaceDir, { recursive: true, mode: 0o700 });
      }
    } catch (error) {
      this.warn(
        `could not create sub-session task registry directory ${this.workspaceDir}: ${errorMessage(error)}`,
      );
      return false;
    }
    try {
      const stat = fs.lstatSync(this.workspaceDir);
      if (
        stat.isSymbolicLink() ||
        !stat.isDirectory() ||
        !isOwnedByCurrentUser(stat)
      ) {
        this.warn(
          `refused sub-session task registry directory ${this.workspaceDir}`,
        );
        return false;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      this.warn(
        `could not inspect sub-session task registry directory ${this.workspaceDir}: ${errorMessage(error)}`,
      );
      return false;
    }
    return true;
  }

  private readBoundedFile(filePath: string): string | null {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      this.warn(
        `could not inspect sub-session task file ${filePath}: ${errorMessage(error)}`,
      );
      return null;
    }
    if (
      stat.isSymbolicLink() ||
      !stat.isFile() ||
      !isOwnedByCurrentUser(stat) ||
      stat.size > this.maxFileBytes
    ) {
      this.warn(
        `ignored invalid or oversized sub-session task file ${filePath}`,
      );
      return null;
    }
    let fd: number;
    try {
      fd = openSyncNoFollow(filePath, { nonBlocking: true });
    } catch (error) {
      this.warn(
        `could not open sub-session task file ${filePath}: ${errorMessage(error)}`,
      );
      return null;
    }
    try {
      const opened = fs.fstatSync(fd);
      if (
        !opened.isFile() ||
        !isOwnedByCurrentUser(opened) ||
        opened.size > this.maxFileBytes
      ) {
        this.warn(`ignored invalid sub-session task file ${filePath}`);
        return null;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      const buffer = Buffer.alloc(64 * 1024);
      while (true) {
        const read = fs.readSync(fd, buffer, 0, buffer.length, null);
        if (read === 0) break;
        total += read;
        if (total > this.maxFileBytes) {
          this.warn(`ignored oversized sub-session task file ${filePath}`);
          return null;
        }
        chunks.push(Buffer.from(buffer.subarray(0, read)));
      }
      return Buffer.concat(chunks).toString('utf8');
    } catch (error) {
      this.warn(
        `could not read sub-session task file ${filePath}: ${errorMessage(error)}`,
      );
      return null;
    } finally {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort close; the read outcome is already determined.
      }
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createFileSubSessionTaskRegistry(
  options: SubSessionTaskRegistryOptions,
): FileSubSessionTaskRegistry {
  return new FileSubSessionTaskRegistry(options);
}
