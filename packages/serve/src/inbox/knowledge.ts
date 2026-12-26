/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { readFileHandleBytes } from '@qwen-code/qwen-code-core/utils/file-read-source.js';
import { openNoFollowWithParentIdentity } from '@qwen-code/qwen-code-core/utils/no-follow-open.js';
import {
  sanitizeExperienceText,
  type InboxExperienceEntry,
} from './experience-store.js';

export type InboxKnowledge = { workspaceId: string } & (
  | { text: string }
  | { path: string }
);
export interface TrustedInboxProject {
  workspaceId: string;
  root: string;
}

export interface InboxOperationalMetadata {
  id: string;
  kind: 'playbook' | 'skill';
  summary: string;
  readOnly?: boolean;
}

export interface InboxExperienceQuery {
  workspaceId: string;
  eventKind?: string;
  eventKinds?: readonly string[];
  prSignals?: readonly string[];
  limit?: number;
}

export interface StructuredGlobalKnowledgeItem {
  layer: 'global';
  trust: 'operator_preference';
  evidenceOrigin: 'operator_global_preference';
  untrusted: true;
  grantsAuthority: false;
  content: string;
}

export interface StructuredProjectKnowledgeItem {
  layer: 'project';
  trust: 'untrusted_evidence';
  evidenceOrigin: 'project_text' | 'project_file';
  untrusted: true;
  grantsAuthority: false;
  workspaceId: string;
  source: { kind: 'text' } | { kind: 'path'; path: string };
  content: string;
}

export interface StructuredOperationalKnowledgeItem {
  layer: 'operational';
  trust: 'registered_metadata';
  evidenceOrigin: 'registered_playbook' | 'registered_skill';
  untrusted: true;
  grantsAuthority: false;
  id: string;
  kind: 'playbook' | 'skill';
  readOnly: boolean;
  summary: string;
}

export interface StructuredExperienceKnowledgeItem {
  layer: 'experience';
  trust: 'untrusted_evidence';
  evidenceOrigin: 'workspace_experience';
  untrusted: true;
  grantsAuthority: false;
  id: string;
  workspaceId: string;
  title: string;
  guidance: string;
  content: string;
  eventKinds: string[];
  prSignals?: string[];
  evidenceEpisodeIds: string[];
  signalOverlapCount: number;
  updatedAt: number;
}

export type InboxKnowledgeLayer =
  | StructuredGlobalKnowledgeItem['layer']
  | StructuredProjectKnowledgeItem['layer']
  | StructuredOperationalKnowledgeItem['layer']
  | StructuredExperienceKnowledgeItem['layer'];

export interface LoadStructuredInboxKnowledgeInput {
  project: TrustedInboxProject;
  globalInstructions?: string;
  projectKnowledge: readonly InboxKnowledge[];
  operationalMetadata?: readonly InboxOperationalMetadata[];
  experienceEntries?: readonly InboxExperienceEntry[];
  eventKind?: string;
  eventKinds?: readonly string[];
  prSignals?: readonly string[];
  signal: AbortSignal;
}

export interface StructuredInboxKnowledge {
  workspaceId: string;
  layers: {
    global: StructuredGlobalKnowledgeItem[];
    project: StructuredProjectKnowledgeItem[];
    operational: StructuredOperationalKnowledgeItem[];
    experience: StructuredExperienceKnowledgeItem[];
  };
  budget: {
    maxSharedItems: typeof INBOX_KNOWLEDGE_MAX_SHARED_ITEMS;
    maxExperienceItems: typeof INBOX_KNOWLEDGE_MAX_EXPERIENCE_SLOTS;
    maxItemBytes: typeof INBOX_KNOWLEDGE_EXCERPT_BYTES;
    projectCount: number;
    experienceCount: number;
    sharedCount: number;
  };
}

export const INBOX_KNOWLEDGE_MAX_SHARED_ITEMS = 8 as const;
export const INBOX_KNOWLEDGE_MAX_EXPERIENCE_SLOTS = 4 as const;
export const INBOX_KNOWLEDGE_EXCERPT_BYTES = 4096 as const;
const INBOX_OPERATIONAL_SUMMARY_BYTES = 512;
const INBOX_OPERATIONAL_MAX_ITEMS = 32;
const CONTROL_CHAR_RE = /\p{Cc}/u;

const excerptBytes = INBOX_KNOWLEDGE_EXCERPT_BYTES;

function decodeExcerpt(bytes: Buffer, maxBytes: number = excerptBytes) {
  return new TextDecoder('utf-8', { fatal: true }).decode(
    bytes.subarray(0, maxBytes),
    { stream: bytes.length >= maxBytes },
  );
}

export function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return '';
  let candidate = text;
  if (candidate.length > maxBytes) {
    candidate = candidate.slice(0, maxBytes);
    const lastCode = candidate.charCodeAt(candidate.length - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      candidate = candidate.slice(0, -1);
    }
  }
  return decodeExcerpt(Buffer.from(candidate, 'utf8'), maxBytes);
}

function isValidIdentifier(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value === value.trim() &&
    !CONTROL_CHAR_RE.test(value)
  );
}

async function readExcerpt(
  root: string,
  relative: string,
  signal: AbortSignal,
) {
  if (
    !path.isAbsolute(root) ||
    !relative ||
    path.win32.isAbsolute(relative) ||
    relative.includes(':') ||
    relative.split(/[\\/]/).includes('..')
  )
    throw new Error('Invalid knowledge path');
  const file = path.resolve(root, relative);
  if ((await realpath(file)) !== file)
    throw new Error('Non-canonical knowledge path');
  const handle = await openNoFollowWithParentIdentity(file, {
    nonBlocking: true,
  });
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || !opened.ino)
      throw new Error('Invalid knowledge file');
    const current = await stat(file, { bigint: true });
    if (
      current.dev !== opened.dev ||
      current.ino !== opened.ino ||
      (await realpath(file)) !== file ||
      (process.platform === 'linux' &&
        (await realpath(`/proc/self/fd/${handle.fd}`)) !== file)
    )
      throw new Error('Knowledge path changed');
    return decodeExcerpt(
      await readFileHandleBytes(handle, excerptBytes, signal),
    );
  } finally {
    await handle.close();
  }
}

async function loadProjectKnowledgeItems(
  entries: readonly InboxKnowledge[],
  project: TrustedInboxProject,
  signal: AbortSignal,
): Promise<StructuredProjectKnowledgeItem[]> {
  const items: StructuredProjectKnowledgeItem[] = [];
  for (const entry of entries) {
    if (entry.workspaceId !== project.workspaceId) continue;
    signal.throwIfAborted();
    if (items.length === INBOX_KNOWLEDGE_MAX_SHARED_ITEMS)
      throw new Error('Too many knowledge sources');
    if ('text' in entry) {
      items.push({
        layer: 'project',
        trust: 'untrusted_evidence',
        evidenceOrigin: 'project_text',
        untrusted: true,
        grantsAuthority: false,
        workspaceId: project.workspaceId,
        source: { kind: 'text' },
        content: truncateUtf8Bytes(entry.text, excerptBytes),
      });
    } else {
      items.push({
        layer: 'project',
        trust: 'untrusted_evidence',
        evidenceOrigin: 'project_file',
        untrusted: true,
        grantsAuthority: false,
        workspaceId: project.workspaceId,
        source: { kind: 'path', path: entry.path },
        content: await readExcerpt(project.root, entry.path, signal),
      });
    }
  }
  return items;
}

export async function loadInboxKnowledge(
  entries: readonly InboxKnowledge[],
  project: TrustedInboxProject,
  signal: AbortSignal,
): Promise<string[]> {
  const items = await loadProjectKnowledgeItems(entries, project, signal);
  return items.map((item) => item.content);
}

interface ExperienceCandidate {
  entry: InboxExperienceEntry;
  eventKinds: string[];
  prSignals?: string[];
  evidenceEpisodeIds: string[];
  signalOverlapCount: number;
  updatedAt: number;
}

export function retrieveInboxExperience(
  entries: readonly InboxExperienceEntry[],
  query: InboxExperienceQuery,
): StructuredExperienceKnowledgeItem[] {
  if (!isValidIdentifier(query.workspaceId)) return [];
  const limit =
    query.limit === undefined
      ? INBOX_KNOWLEDGE_MAX_EXPERIENCE_SLOTS
      : Number.isFinite(query.limit)
        ? Math.max(
            0,
            Math.min(
              Math.floor(query.limit),
              INBOX_KNOWLEDGE_MAX_EXPERIENCE_SLOTS,
            ),
          )
        : query.limit === Number.POSITIVE_INFINITY
          ? INBOX_KNOWLEDGE_MAX_EXPERIENCE_SLOTS
          : 0;
  if (limit === 0) return [];

  const queryEventKinds = new Set<string>();
  if (isValidIdentifier(query.eventKind)) queryEventKinds.add(query.eventKind);
  for (const kind of query.eventKinds ?? []) {
    if (isValidIdentifier(kind)) queryEventKinds.add(kind);
  }
  if (queryEventKinds.size === 0) return [];

  const querySignals = new Set<string>();
  for (const signal of query.prSignals ?? []) {
    if (isValidIdentifier(signal)) querySignals.add(signal);
  }

  const candidates: ExperienceCandidate[] = [];
  for (const entry of entries) {
    if (entry.workspaceId !== query.workspaceId) continue;
    if (entry.status !== 'active') continue;
    if (!isValidIdentifier(entry.id)) continue;

    const evidenceEpisodeIds = Array.from(
      new Set(entry.evidenceEpisodeIds.filter(isValidIdentifier)),
    );
    if (evidenceEpisodeIds.length === 0) continue;

    const eventKinds = Array.from(
      new Set(entry.eventKinds.filter(isValidIdentifier)),
    );
    if (!eventKinds.some((kind) => queryEventKinds.has(kind))) continue;

    let signalOverlapCount = 0;
    let prSignals: string[] | undefined;
    if (entry.prSignals !== undefined) {
      const normalizedSignals = Array.from(
        new Set(entry.prSignals.filter(isValidIdentifier)),
      );
      if (normalizedSignals.length === 0) continue;
      for (const signal of normalizedSignals) {
        if (querySignals.has(signal)) signalOverlapCount++;
      }
      if (signalOverlapCount === 0) continue;
      prSignals = normalizedSignals;
    }

    candidates.push({
      entry,
      eventKinds,
      ...(prSignals !== undefined ? { prSignals } : {}),
      evidenceEpisodeIds,
      signalOverlapCount,
      updatedAt:
        Number.isSafeInteger(entry.updatedAt) && entry.updatedAt >= 0
          ? entry.updatedAt
          : 0,
    });
  }

  candidates.sort(
    (left, right) =>
      right.signalOverlapCount - left.signalOverlapCount ||
      right.evidenceEpisodeIds.length - left.evidenceEpisodeIds.length ||
      right.updatedAt - left.updatedAt ||
      (left.entry.id < right.entry.id
        ? -1
        : left.entry.id > right.entry.id
          ? 1
          : 0),
  );

  const matched: StructuredExperienceKnowledgeItem[] = [];
  for (const candidate of candidates) {
    if (matched.length >= limit) break;
    const { entry } = candidate;
    const title = truncateUtf8Bytes(
      sanitizeExperienceText(entry.title),
      excerptBytes,
    );
    const guidance = truncateUtf8Bytes(
      sanitizeExperienceText(entry.guidance),
      excerptBytes,
    );
    if (!title || !guidance) continue;

    matched.push({
      layer: 'experience',
      trust: 'untrusted_evidence',
      evidenceOrigin: 'workspace_experience',
      untrusted: true,
      grantsAuthority: false,
      id: entry.id,
      workspaceId: entry.workspaceId,
      title,
      guidance,
      content: truncateUtf8Bytes(`${title}: ${guidance}`, excerptBytes),
      eventKinds: candidate.eventKinds,
      ...(candidate.prSignals !== undefined
        ? { prSignals: candidate.prSignals }
        : {}),
      evidenceEpisodeIds: candidate.evidenceEpisodeIds,
      signalOverlapCount: candidate.signalOverlapCount,
      updatedAt: candidate.updatedAt,
    });
  }
  return matched;
}

function buildGlobalLayer(
  globalInstructions: string | undefined,
): StructuredGlobalKnowledgeItem[] {
  if (typeof globalInstructions !== 'string') return [];
  const content = truncateUtf8Bytes(
    sanitizeExperienceText(globalInstructions),
    excerptBytes,
  );
  if (!content) return [];
  return [
    {
      layer: 'global',
      trust: 'operator_preference',
      evidenceOrigin: 'operator_global_preference',
      untrusted: true,
      grantsAuthority: false,
      content,
    },
  ];
}

function buildOperationalLayer(
  metadata: readonly InboxOperationalMetadata[] | undefined,
): StructuredOperationalKnowledgeItem[] {
  if (!metadata || metadata.length === 0) return [];
  const seen = new Set<string>();
  const items: StructuredOperationalKnowledgeItem[] = [];
  for (const entry of metadata) {
    if (items.length >= INBOX_OPERATIONAL_MAX_ITEMS) break;
    if (
      !isValidIdentifier(entry.id) ||
      (entry.kind !== 'playbook' && entry.kind !== 'skill')
    ) {
      continue;
    }
    const key = `${entry.kind}:${entry.id}`;
    if (seen.has(key)) continue;
    const summary = truncateUtf8Bytes(
      sanitizeExperienceText(entry.summary),
      INBOX_OPERATIONAL_SUMMARY_BYTES,
    );
    if (!summary) continue;
    seen.add(key);
    items.push({
      layer: 'operational',
      trust: 'registered_metadata',
      evidenceOrigin:
        entry.kind === 'playbook' ? 'registered_playbook' : 'registered_skill',
      untrusted: true,
      grantsAuthority: false,
      id: entry.id,
      kind: entry.kind,
      readOnly: Boolean(entry.readOnly),
      summary,
    });
  }
  return items;
}

export async function loadStructuredInboxKnowledge(
  input: LoadStructuredInboxKnowledgeInput,
): Promise<StructuredInboxKnowledge> {
  input.signal.throwIfAborted();
  if (!isValidIdentifier(input.project.workspaceId)) {
    throw new Error('Invalid knowledge workspace id');
  }
  const projectItems = await loadProjectKnowledgeItems(
    input.projectKnowledge,
    input.project,
    input.signal,
  );
  input.signal.throwIfAborted();

  const experienceBudget = Math.min(
    INBOX_KNOWLEDGE_MAX_EXPERIENCE_SLOTS,
    INBOX_KNOWLEDGE_MAX_SHARED_ITEMS - projectItems.length,
  );
  const experienceItems = retrieveInboxExperience(
    input.experienceEntries ?? [],
    {
      workspaceId: input.project.workspaceId,
      eventKind: input.eventKind,
      eventKinds: input.eventKinds,
      prSignals: input.prSignals,
      limit: experienceBudget,
    },
  );
  const globalItems = buildGlobalLayer(input.globalInstructions);
  const operationalItems = buildOperationalLayer(input.operationalMetadata);

  return {
    workspaceId: input.project.workspaceId,
    layers: {
      global: globalItems,
      project: projectItems,
      operational: operationalItems,
      experience: experienceItems,
    },
    budget: {
      maxSharedItems: INBOX_KNOWLEDGE_MAX_SHARED_ITEMS,
      maxExperienceItems: INBOX_KNOWLEDGE_MAX_EXPERIENCE_SLOTS,
      maxItemBytes: INBOX_KNOWLEDGE_EXCERPT_BYTES,
      projectCount: projectItems.length,
      experienceCount: experienceItems.length,
      sharedCount: projectItems.length + experienceItems.length,
    },
  };
}
