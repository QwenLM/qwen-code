/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { posix, win32 } from 'node:path';
import { resolveBuiltinToolName, ToolNames } from '../tools/tool-names.js';
import { isTerminalImageDisplay, type ToolArtifact } from '../tools/tools.js';
import { unescapeShellSpecials } from '../utils/paths.js';
import type { ChatRecord } from './chatRecordingService.js';
import {
  isRestorablePersistedArtifact,
  normalizeEventPayload,
  rebuildSessionArtifactSnapshot,
  selectActiveSideArtifactRecordUuids,
  sessionArtifactIdentityKey,
  stableSessionArtifactId,
  WORKSPACE_CONTENT_SHA256_METADATA_KEY,
  type PersistedSessionArtifact,
} from './session-artifact-persistence.js';

export interface PortableSessionTarget {
  sessionId: string;
  cwd: string;
  skippedReasons?: ReadonlyMap<string, string>;
  restoredArtifacts?: ReadonlyMap<string, PersistedSessionArtifact>;
}

function sameWorkspaceRegistration(
  first: PersistedSessionArtifact,
  second: PersistedSessionArtifact,
) {
  return (
    first.workspacePath === second.workspacePath &&
    first.createdAt === second.createdAt
  );
}

function verifyWorkspaceDigests(
  journal: ChatRecord[],
  artifacts: PersistedSessionArtifact[],
) {
  const registrations = new Map<string, PersistedSessionArtifact>();
  for (const record of journal) {
    if (record.subtype !== 'session_artifact_event') continue;
    const event = normalizeEventPayload(record.systemPayload, []);
    for (const {
      action,
      artifactId,
      artifact,
      workspaceContentRegisteredBy,
    } of event?.changes ?? []) {
      // Older tool events could come from replay, even updates marked
      // verified. Replay never created client or hook registrations.
      if (
        action !== 'removed' &&
        artifact?.storage === 'workspace' &&
        artifact.metadata?.[WORKSPACE_CONTENT_SHA256_METADATA_KEY] &&
        (workspaceContentRegisteredBy ||
          (action === 'created' && artifact.source !== 'tool'))
      ) {
        registrations.set(artifactId, artifact);
      } else {
        registrations.delete(artifactId);
      }
    }
  }
  return artifacts.map((artifact) => {
    const digest = artifact.metadata?.[WORKSPACE_CONTENT_SHA256_METADATA_KEY];
    if (artifact.storage !== 'workspace' || digest === undefined)
      return artifact;
    const registered = registrations.get(artifact.id);
    if (
      registered &&
      sameWorkspaceRegistration(registered, artifact) &&
      registered.revision === artifact.revision &&
      registered.metadata?.[WORKSPACE_CONTENT_SHA256_METADATA_KEY] === digest
    ) {
      return artifact;
    }
    const metadata = { ...artifact.metadata };
    delete metadata[WORKSPACE_CONTENT_SHA256_METADATA_KEY];
    return { ...artifact, metadata };
  });
}

export function portableArtifactJournal(
  records: ChatRecord[],
  active: ChatRecord[],
  sessionId: string,
) {
  const selected = new Set(
    selectActiveSideArtifactRecordUuids(
      records,
      active.map((r) => r.uuid),
    ),
  );
  const journal = records.filter((record) => selected.has(record.uuid));
  for (const record of journal) {
    const payload = record.systemPayload;
    if (payload && 'sessionId' in payload && payload.sessionId !== sessionId)
      throw new Error('Artifact journal belongs to a different session.');
  }
  const warnings: string[] = [];
  const snapshot = rebuildSessionArtifactSnapshot(journal, sessionId, warnings);
  return {
    last: journal.at(-1),
    // A missing removal must never resurrect an earlier registration.
    incomplete: warnings.length > 0,
    artifacts: warnings.length
      ? []
      : verifyWorkspaceDigests(
          journal,
          snapshot?.artifacts.filter(isRestorablePersistedArtifact) ?? [],
        ),
  };
}

type Notice = { title: string; artifactId: string; reason: string };

function pathKey(value: string, cwd: string, tool?: string): string {
  const input = tool ? value.trim() : value;
  if (/^(?:[a-z]:[\\/]|\\\\)/i.test(cwd)) {
    return win32.relative(cwd, win32.resolve(cwd, input)).replaceAll('\\', '/');
  }
  const base = posix.resolve('/', cwd);
  const path =
    tool && tool !== ToolNames.RECORD_ARTIFACT
      ? unescapeShellSpecials(input)
      : input;
  return posix.relative(base, posix.resolve(base, path));
}

function portableToolName(name: string): string {
  return resolveBuiltinToolName(name) ?? name.toLowerCase();
}

const WORKSPACE_PATH_FIELDS = new Map<string, string>([
  [ToolNames.EDIT, 'file_path'],
  [ToolNames.WRITE_FILE, 'file_path'],
  [ToolNames.DISPLAY_IMAGE, 'file_path'],
  [ToolNames.NOTEBOOK_EDIT, 'notebook_path'],
  [ToolNames.RECORD_ARTIFACT, 'workspacePath'],
]);

export class PortableArtifactReferences {
  private readonly byKey = new Map<string, Notice>();
  private readonly byCall = new Map<string, Notice[]>();
  private readonly byTurn = new Map<string, Notice[]>();

  constructor(
    artifacts: PersistedSessionArtifact[],
    private readonly sourceSessionId: string,
    private readonly target?: PortableSessionTarget,
  ) {
    const append = (
      index: Map<string, Notice[]>,
      id: string,
      notice: Notice,
    ) => {
      const entries = index.get(id);
      if (entries) entries.push(notice);
      else index.set(id, [notice]);
    };
    for (const artifact of artifacts) {
      const { title, id: artifactId } = artifact;
      const notice = {
        title,
        artifactId,
        reason: target?.skippedReasons?.get(artifactId) ?? 'excluded',
      };
      const key = sessionArtifactIdentityKey(artifact);
      if (key) this.byKey.set(key, notice);
      const turns = artifact.turnAttributions ?? [];
      const active = turns.filter((entry) => entry.action !== 'removed');
      const calls = new Set([
        artifact.toolCallId,
        ...active.map((entry) => entry.toolCallId),
      ]);
      const ids = new Set(active.map((entry) => entry.turnId));
      if (artifact.turnId && !turns.some((a) => a.turnId === artifact.turnId))
        ids.add(artifact.turnId);
      for (const id of calls) if (id) append(this.byCall, id, notice);
      for (const id of ids) append(this.byTurn, id, notice);
    }
  }

  hasRestoredTurn(id: string) {
    return this.byTurn
      .get(id)
      ?.some((item) => this.target?.restoredArtifacts?.has(item.artifactId));
  }

  omittedForPrompt(record: ChatRecord) {
    const saved = record.systemPayload;
    const omitted = new Map<string, Notice>();
    if (
      saved &&
      'omittedArtifacts' in saved &&
      Array.isArray(saved.omittedArtifacts)
    ) {
      for (const item of saved.omittedArtifacts) {
        if (
          typeof item?.title === 'string' &&
          typeof item.artifactId === 'string' &&
          typeof item.reason === 'string'
        ) {
          const { title, artifactId, reason } = item;
          omitted.set(artifactId, {
            title,
            artifactId,
            reason: this.target?.skippedReasons?.get(artifactId) ?? reason,
          });
        }
      }
    }
    for (const id of [record.daemonPromptId, record.promptId]) {
      if (!id) continue;
      for (const item of this.byTurn.get(id) ?? [])
        omitted.set(item.artifactId, item);
      this.byTurn.delete(id);
    }
    return [...omitted.values()].filter(
      (item) => !this.target?.restoredArtifacts?.has(item.artifactId),
    );
  }

  cards(raw: unknown, cwd: string, callId?: string) {
    const notices = new Map<string, Notice>();
    for (const item of this.byCall.get(callId ?? '') ?? [])
      notices.set(item.artifactId, item);
    if (Array.isArray(raw)) {
      for (const item of raw as ToolArtifact[]) {
        if (!item || typeof item.title !== 'string') continue;
        const key = sessionArtifactIdentityKey({
          ...item,
          workspacePath: item.workspacePath && pathKey(item.workspacePath, cwd),
        });
        const original = key && this.byKey.get(key);
        if (original) notices.set(original.artifactId, original);
        else {
          const id = item.metadata?.['artifactId'];
          const status = item.metadata?.['portableStatus'];
          const artifactId =
            typeof id === 'string' && typeof status === 'string'
              ? id
              : key
                ? stableSessionArtifactId(this.sourceSessionId, key)
                : undefined;
          if (!artifactId) continue;
          const reason =
            this.target?.skippedReasons?.get(artifactId) ??
            (typeof status === 'string' ? status : 'excluded');
          notices.set(artifactId, { title: item.title, artifactId, reason });
        }
      }
    }
    return [...notices.values()].map(
      ({ title, artifactId, reason }): ToolArtifact => {
        const restored = this.target?.restoredArtifacts?.get(artifactId);
        if (restored) {
          const {
            kind,
            storage,
            title,
            workspacePath,
            managedId,
            url,
            mimeType,
            sizeBytes,
            metadata,
          } = restored;
          return {
            kind,
            storage,
            title,
            workspacePath,
            managedId,
            url,
            mimeType,
            sizeBytes,
            metadata,
          };
        }
        return { title, metadata: { artifactId, portableStatus: reason } };
      },
    );
  }

  toolArguments(
    fields: Record<string, unknown>,
    cwd: string,
    name: string,
    callId?: string,
    exportedArtifactId?: unknown,
  ): { args: Record<string, unknown>; artifactId?: string } {
    const args = this.toolFields(fields, cwd, name);
    const tool = portableToolName(name);
    if (tool === ToolNames.TOOL_CALL) {
      const nestedTool = fields['name'];
      const nestedArgs = fields['arguments'];
      if (
        typeof nestedTool === 'string' &&
        portableToolName(nestedTool) !== ToolNames.TOOL_CALL &&
        nestedArgs &&
        typeof nestedArgs === 'object' &&
        !Array.isArray(nestedArgs)
      ) {
        const nested = this.toolArguments(
          nestedArgs as Record<string, unknown>,
          cwd,
          nestedTool,
          callId,
          exportedArtifactId,
        );
        args['arguments'] = nested.args;
        return { args, artifactId: nested.artifactId };
      }
    }
    const field = WORKSPACE_PATH_FIELDS.get(tool);
    if (!field || !callId) return { args };
    const value = fields[field];
    const artifactId =
      typeof value === 'string'
        ? this.byKey.get('workspace:' + pathKey(value, cwd, tool))?.artifactId
        : typeof exportedArtifactId === 'string'
          ? exportedArtifactId
          : undefined;
    if (
      !artifactId ||
      !this.byCall.get(callId)?.some((item) => item.artifactId === artifactId)
    ) {
      return { args };
    }
    const restored = this.target?.restoredArtifacts?.get(artifactId);
    if (restored?.workspacePath) args[field] = restored.workspacePath;
    // Preserve the association on export without putting a path in model args.
    return this.target ? { args } : { args, artifactId };
  }

  // A replayed file reference can point at an unrelated file in the destination.
  toolFields(fields: Record<string, unknown>, cwd: string, name: string) {
    const tool = portableToolName(name);
    const deferredFileDisplay =
      tool === ToolNames.TOOL_CALL &&
      (isTerminalImageDisplay(fields) ||
        (typeof fields['fileDiff'] === 'string' &&
          typeof fields['newContent'] === 'string'));
    const next = { ...fields };
    delete next['_portableArtifacts'];
    if (tool === ToolNames.RECORD_ARTIFACT) {
      for (const key of ['workspacePath', 'managedId', 'url', 'metadata'])
        delete next[key];
    }
    if (tool === ToolNames.NOTEBOOK_EDIT) delete next['notebook_path'];
    for (const key of ['file_path', 'filePath', 'path', 'fileName']) {
      const path = fields[key];
      if (
        tool === ToolNames.EDIT ||
        tool === ToolNames.WRITE_FILE ||
        tool === ToolNames.NOTEBOOK_EDIT ||
        tool === ToolNames.DISPLAY_IMAGE ||
        tool === ToolNames.ARTIFACT ||
        deferredFileDisplay ||
        (typeof path === 'string' &&
          this.byKey.has('workspace:' + pathKey(path, cwd)))
      )
        delete next[key];
    }
    return next;
  }
}
