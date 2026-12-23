/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { posix } from 'node:path';
import { resolveBuiltinToolName, ToolNames } from '../tools/tool-names.js';
import { isTerminalImageDisplay, type ToolArtifact } from '../tools/tools.js';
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
  // A snapshot can save a digest observed during a status refresh. Only
  // registration events can establish the original digest for a file.
  for (const record of journal) {
    if (record.subtype !== 'session_artifact_event') continue;
    const event = normalizeEventPayload(record.systemPayload, []);
    for (const {
      action,
      artifactId,
      artifact,
      workspaceContentVerified,
    } of event?.changes ?? []) {
      if (
        action === 'removed' ||
        artifact?.storage !== 'workspace' ||
        !artifact.metadata?.[WORKSPACE_CONTENT_SHA256_METADATA_KEY]
      ) {
        registrations.delete(artifactId);
        continue;
      }
      const previous = registrations.get(artifactId);
      if (
        action === 'created' ||
        workspaceContentVerified ||
        (previous &&
          sameWorkspaceRegistration(previous, artifact) &&
          (artifact.revision ?? 0) > (previous.revision ?? 0))
      ) {
        registrations.set(artifactId, artifact);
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

function pathKey(value: string, cwd: string): string {
  const base = posix.resolve('/', cwd.replaceAll('\\', '/'));
  return posix.relative(base, posix.resolve(base, value.replaceAll('\\', '/')));
}

function portableToolName(name: string): string {
  return resolveBuiltinToolName(name) ?? name.toLowerCase();
}

export class PortableArtifactReferences {
  private readonly byKey = new Map<string, Notice>();
  private readonly byCall = new Map<string, Notice[]>();
  private readonly byTurn = new Map<string, Notice[]>();

  constructor(
    artifacts: PersistedSessionArtifact[],
    private readonly sourceSessionId: string,
    private readonly skippedReasons?: ReadonlyMap<string, string>,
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
        reason: skippedReasons?.get(artifactId) ?? 'excluded',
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
            reason: this.skippedReasons?.get(artifactId) ?? reason,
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
    return [...omitted.values()];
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
            this.skippedReasons?.get(artifactId) ??
            (typeof status === 'string' ? status : 'excluded');
          notices.set(artifactId, { title: item.title, artifactId, reason });
        }
      }
    }
    return [...notices.values()].map(({ title, artifactId, reason }) => ({
      title,
      metadata: { artifactId, portableStatus: reason },
    }));
  }

  toolArguments(fields: Record<string, unknown>, cwd: string, name: string) {
    const next = this.toolFields(fields, cwd, name);
    if (portableToolName(name) === ToolNames.TOOL_CALL) {
      const target = fields['name'];
      const args = fields['arguments'];
      if (
        typeof target === 'string' &&
        args &&
        typeof args === 'object' &&
        !Array.isArray(args)
      ) {
        next['arguments'] = this.toolFields(
          args as Record<string, unknown>,
          cwd,
          target,
        );
      }
    }
    return next;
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
