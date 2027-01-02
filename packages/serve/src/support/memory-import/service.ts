/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import { isMap, parseDocument } from 'yaml';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { getImportedProjectMemoryRoot } from '@qwen-code/qwen-code-core/memory/import-paths.js';
import {
  getUserAutoMemoryRoot,
  getMemoryRootTrustedAnchor,
} from '@qwen-code/qwen-code-core/memory/paths.js';
import {
  scanAutoMemorySnapshot,
  parseAutoMemoryTopicDocument,
} from '@qwen-code/qwen-code-core/memory/structured-scan.js';
import {
  tokenizeMemoryRecallTerms,
  tokenizeMemoryRecallText,
} from '@qwen-code/qwen-code-core/memory/recall.js';
import { rebuildAutoMemoryIndexAtRoot } from '@qwen-code/qwen-code-core/memory/indexer.js';
import {
  validateMemoryImportBatchProposal,
  memoryImportReservation,
  type MemoryImportBatchProposal,
  type MemoryImportModelInput,
  type MemoryImportProposal,
} from '@qwen-code/qwen-code-core/memory/import-model.js';
import {
  MEMORY_IMPORT_BUDGET,
  packMemoryImportSections,
} from '@qwen-code/qwen-code-core/memory/import-budget.js';
import { resolveTrustedMemoryFile } from '@qwen-code/qwen-code-core/memory/trusted-memory-filesystem.js';
import type { ServeMemoryImportTarget } from '../../host.js';
import {
  digest,
  previewSource,
  MemoryImportRequestError,
  type ImportSection,
} from './source.js';

export class MemoryImportNotFoundError extends Error {
  readonly code = 'ENOENT';
}

type Scope = 'project' | 'user';
export interface ImportSelection {
  id: string;
  scope: Scope;
}
export interface ImportItemResult {
  id: string;
  scope: Scope;
  status: 'pending' | 'added' | 'duplicate' | 'conflict' | 'skipped' | 'failed';
  reason?: string;
  refs?: string[];
}
export interface ImportTask {
  version: 1;
  kind: 'task';
  id: string;
  status: 'queued' | 'running' | 'completed' | 'partial' | 'cancelled';
  createdAt: string;
  updatedAt: string;
  items: ImportItemResult[];
  usage: { modelCalls: number; reservedTokens: number };
  budget: { maxCalls: number; maxReservedTokens: number };
  result?: {
    sourceSections: number;
    newDocuments: number;
    duplicateSections: number;
    conflictSections: number;
    failedSections: number;
  };
}
interface StoredTask extends ImportTask {
  requestDigest: string;
}
interface PreparedBatch {
  baseline: Array<{ ref: string; digest: string }>;
  scope: Scope;
  sections: Array<{ id: string; key: string }>;
  proposal: MemoryImportBatchProposal;
}
class ImportBudgetError extends Error {}
class ImportContextError extends Error {}
interface RetainedSource {
  sections: Array<ImportSection & { scope: Scope }>;
}
interface LedgerRecord {
  batchId: string;
  phase: 'intent' | 'committed';
  outputs: Array<{ relativePath: string; digest: string; bodyDigest: string }>;
  stage: string;
  memoryVersion?: string;
  outcome: ImportItemResult;
}
type Ledger = Record<string, LedgerRecord>;
const heldLocks = new AsyncLocalStorage<AbortSignal>();
export interface ImportServiceOptions {
  projectRoot: string;
  target?: ServeMemoryImportTarget;
  assertActive: () => void;
  propose: (
    input: MemoryImportModelInput,
    signal: AbortSignal,
  ) => Promise<MemoryImportBatchProposal>;
  shutdownSignal?: AbortSignal;
  onWorkerStart?: (worker: Promise<void>) => void;
}
const exists = async (file: string) =>
  fs.lstat(file).then(
    () => true,
    (error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    },
  );

// Reject symlinked runtime state before reading or publishing private sources.
async function privateDirectory(
  directory: string,
  anchor: string,
): Promise<void> {
  const relative = path.relative(anchor, directory);
  if (relative.startsWith('..') || path.isAbsolute(relative))
    throw new Error('Import path escapes runtime.');
  let current = anchor;
  for (const part of ['', ...relative.split(path.sep).filter(Boolean)]) {
    if (part) current = path.join(current, part);
    await fs.mkdir(current, { mode: 0o700 }).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    });
    const stat = await fs.lstat(current);
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw new Error('Import runtime directory must not be a symlink.');
  }
}
async function readJson<T>(file: string): Promise<T> {
  const handle = await fs.open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 16 * 1024 * 1024)
      throw new Error('Invalid import state file.');
    const buffer = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > stat.size)
      throw new Error('Import state exceeds the supported limit.');
    return JSON.parse(buffer.subarray(0, bytesRead).toString('utf8')) as T;
  } finally {
    await handle.close();
  }
}
async function moveFileAcrossFs(src: string, dst: string): Promise<void> {
  try {
    await fs.rename(src, dst);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    const content = await fs.readFile(src);
    const tmp = `${dst}.${randomUUID()}.tmp`;
    await fs.writeFile(tmp, content, { mode: 0o600, flag: 'wx' });
    try {
      heldLocks.getStore()?.throwIfAborted();
      await fs.rename(tmp, dst);
    } finally {
      await fs.rm(tmp, { force: true });
    }
    await fs.rm(src, { force: true });
  }
}

async function writeJson(file: string, value: unknown): Promise<void> {
  heldLocks.getStore()?.throwIfAborted();
  const tmp = `${file}.${randomUUID()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
  try {
    heldLocks.getStore()?.throwIfAborted();
    await fs.rename(tmp, file);
  } finally {
    await fs.rm(tmp, { force: true });
  }
}
async function abortable<T>(
  signal: AbortSignal,
  work: () => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => reject(new Error('Import cancelled.'));
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([work(), cancelled]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}
function publicTask(task: StoredTask): ImportTask {
  const { requestDigest: _requestDigest, ...result } = task;
  return structuredClone({
    ...result,
    usage: task.usage ?? { modelCalls: 0, reservedTokens: 0 },
    budget: task.budget ?? { maxCalls: 0, maxReservedTokens: 0 },
    result: {
      sourceSections: task.items.length,
      newDocuments: task.items
        .filter((item) => item.status === 'added')
        .reduce((n, item) => n + (item.refs?.length ?? 0), 0),
      duplicateSections: task.items.filter(
        (item) => item.status === 'duplicate',
      ).length,
      conflictSections: task.items.filter((item) => item.status === 'conflict')
        .length,
      failedSections: task.items.filter((item) => item.status === 'failed')
        .length,
    },
  });
}
const HARNESS_INDEX_LOCK_NAME = '.memory-index.lock';
const HARNESS_INDEX_LOCK_STALE_MS = 5_000;
const HARNESS_INDEX_LOCK_TIMEOUT_MS = 10_000;
const HARNESS_INDEX_CAS_MAX_ATTEMPTS = 5;

export async function withHarnessMemoryIndexLock<T>(
  dirReal: string,
  work: () => Promise<T>,
  options?: { staleMs?: number; timeoutMs?: number },
): Promise<T> {
  const lockDir = path.join(dirReal, HARNESS_INDEX_LOCK_NAME);
  const ownerToken = randomUUID();
  const ownerFile = path.join(lockDir, `owner-${ownerToken}`);
  const staleMs = options?.staleMs ?? HARNESS_INDEX_LOCK_STALE_MS;
  const timeoutMs = options?.timeoutMs ?? HARNESS_INDEX_LOCK_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  while (true) {
    heldLocks.getStore()?.throwIfAborted();
    try {
      await fs.mkdir(lockDir, { mode: 0o700 });
      try {
        await fs.writeFile(ownerFile, ownerToken, {
          encoding: 'utf8',
          mode: 0o600,
          flag: 'wx',
        });
      } catch (writeError) {
        await fs.rmdir(lockDir).catch(() => {});
        throw writeError;
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const stat = await fs.lstat(lockDir).catch(() => undefined);
      if (stat?.isDirectory() && Date.now() - stat.mtimeMs > staleMs) {
        const staleDir = path.join(
          dirReal,
          `${HARNESS_INDEX_LOCK_NAME}.stale.${randomUUID()}`,
        );
        const reclaimed = await fs.rename(lockDir, staleDir).then(
          () => true,
          () => false,
        );
        if (reclaimed) {
          await fs
            .rm(staleDir, { recursive: true, force: true })
            .catch(() => {});
          continue;
        }
      }
      if (Date.now() >= deadline) {
        throw new Error('Timed out waiting for MEMORY.md index lock.');
      }
      await new Promise((resolve) =>
        setTimeout(resolve, 10 + Math.floor(Math.random() * 20)),
      );
    }
  }
  try {
    return await work();
  } finally {
    const owned = await fs.unlink(ownerFile).then(
      () => true,
      () => false,
    );
    if (owned) {
      await fs.rmdir(lockDir).catch(() => {});
    }
  }
}

const HARNESS_FRONTMATTER_RE =
  /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n([\s\S]*))?$/;
const HARNESS_VALID_TYPES = new Set([
  'user',
  'feedback',
  'project',
  'reference',
]);

interface ParsedExistingMemory {
  title: string;
  description: string;
  type: string;
  category: string;
  keywords: string[];
  usageScenarios: string[];
  body: string;
}

function parseExistingMemoryDocument(
  content: string,
  allowHarnessFormat: boolean,
  refName = 'existing.md',
): ParsedExistingMemory | null {
  const legacy = parseAutoMemoryTopicDocument('existing.md', content);
  if (legacy) {
    return {
      title: legacy.title,
      description: legacy.description,
      type: legacy.type,
      category: legacy.category,
      keywords: legacy.keywords,
      usageScenarios: legacy.usageScenarios,
      body: legacy.body,
    };
  }
  if (!allowHarnessFormat) return null;
  const fallbackTitle = path.basename(refName, '.md') || 'memory';
  const match = content.match(HARNESS_FRONTMATTER_RE);
  if (!match) {
    return {
      title: fallbackTitle,
      description: '',
      type: 'project',
      category: 'uncategorized',
      keywords: [],
      usageScenarios: [],
      body: content.trim(),
    };
  }
  const frontmatterBlock = match[1] ?? '';
  let parsedTitle = '';
  let parsedDescription = '';
  let parsedType: string | undefined;

  const yamlDoc = parseDocument(frontmatterBlock, { schema: 'core' });
  if (yamlDoc.errors.length === 0 && isMap(yamlDoc.contents)) {
    try {
      const obj = yamlDoc.toJS({ schema: 'core' }) as Record<string, unknown>;
      if (typeof obj['name'] === 'string') parsedTitle = obj['name'];
      else if (typeof obj['title'] === 'string') parsedTitle = obj['title'];
      if (typeof obj['description'] === 'string') {
        parsedDescription = obj['description'];
      }
      const meta = obj['metadata'];
      if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
        const metaType = (meta as Record<string, unknown>)['type'];
        if (typeof metaType === 'string') parsedType = metaType.trim();
      }
      if (!parsedType && typeof obj['type'] === 'string') {
        parsedType = obj['type'].trim();
      }
    } catch {
      // Fall back to line-wise frontmatter scan below.
    }
  }
  if (!parsedTitle && !parsedDescription && !parsedType) {
    const fm: Record<string, string> = {};
    for (const line of frontmatterBlock.split('\n')) {
      const colonIdx = line.indexOf(':');
      if (colonIdx > 0) {
        const key = line.slice(0, colonIdx).trim();
        const value = line.slice(colonIdx + 1).trim();
        if (value) fm[key] = value.replace(/^["']|["']$/g, '');
      }
    }
    parsedTitle = fm['name'] || fm['title'] || '';
    parsedDescription = fm['description'] || '';
    parsedType = fm['type'];
  }
  const type =
    parsedType && HARNESS_VALID_TYPES.has(parsedType) ? parsedType : 'project';
  const title = parsedTitle.replace(/\s+/g, ' ').trim() || fallbackTitle;
  const description = parsedDescription.replace(/\s+/g, ' ').trim();
  return {
    title,
    description,
    type,
    category: 'uncategorized',
    keywords: [],
    usageScenarios: description ? [description] : [],
    body: (match[2] ?? '').trim(),
  };
}

function sanitizeHarnessIndexText(value: string): string {
  return (
    value
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
      .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
      .replace(/\]\(/g, '] (')
      .replace(/`/g, "'")
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200)
  );
}

function selectImportContext(
  existing: MemoryImportModelInput['existing'],
  sources: readonly string[],
  allowHarnessFormat = false,
): MemoryImportModelInput['existing'] {
  const queries = sources.map((source) => ({
    text: source.normalize('NFKC').toLowerCase(),
    terms: tokenizeMemoryRecallTerms(source),
  }));
  const index = existing.map((item) => {
    const parsed = parseExistingMemoryDocument(
      item.content,
      allowHarnessFormat,
      item.ref.split(':').at(-1),
    );
    if (!parsed)
      throw new ImportContextError(
        'Existing memory has no bounded metadata index. Repair its native metadata before importing.',
      );
    const metadata = JSON.stringify({
      name: parsed.title,
      description: parsed.description,
      type: parsed.type,
      category: parsed.category,
      keywords: parsed.keywords,
      usage_scenarios: parsed.usageScenarios,
    });
    const words = tokenizeMemoryRecallText(
      [parsed.title, ...parsed.keywords].join(' '),
    );
    const anchors = [parsed.title, parsed.description]
      .map((text) => text.normalize('NFKC').toLowerCase().trim())
      .filter((text) => tokenizeMemoryRecallText(text).length >= 2);
    const body = parsed.body.normalize('NFKC').toLowerCase().trim();
    const strongRelevant = queries.some(({ text, terms }) => {
      if (
        anchors.some((anchor) => text.includes(anchor)) ||
        (body.length > 0 && text.includes(body))
      )
        return true;
      const shared = words.filter((word) => terms.has(word));
      return shared.length >= 2 && shared.length >= words.length / 2;
    });
    const fallbackWords =
      !strongRelevant && parsed.keywords.length === 0 && parsed.description
        ? tokenizeMemoryRecallText([parsed.title, parsed.description].join(' '))
        : [];
    const softRelevant =
      fallbackWords.length >= 2 &&
      queries.some(({ terms }) => {
        const shared = fallbackWords.filter((word) => terms.has(word));
        return shared.length >= 2 && shared.length >= fallbackWords.length / 2;
      });
    return {
      ref: item.ref,
      fullContent: item.content,
      metadata,
      tier: strongRelevant ? 'strong' : softRelevant ? 'soft' : 'index',
    };
  });
  // Strong matches are required full evidence (fail closed above 32 KiB).
  // Reserve indexOnly metadata slots for all non-strong entries first so soft
  // full-body upgrades never evict other existing memories from the context,
  // then upgrade soft matches in order using any remaining budget.
  const context: MemoryImportModelInput['existing'] = [];
  let bytes = 2;
  const tryAdmit = (entry: {
    ref: string;
    content: string;
    indexOnly: boolean;
  }): boolean => {
    const size =
      Buffer.byteLength(JSON.stringify(entry)) + (context.length ? 1 : 0);
    if (bytes + size > MEMORY_IMPORT_BUDGET.contextBytes) return false;
    bytes += size;
    context.push(entry);
    return true;
  };
  for (const item of index.filter((entry) => entry.tier === 'strong')) {
    if (
      !tryAdmit({ ref: item.ref, content: item.fullContent, indexOnly: false })
    )
      throw new ImportContextError(
        'Relevant existing evidence exceeds the 32 KiB import context budget. Select a narrower source group or consolidate existing memory before retrying. No model call was made.',
      );
  }
  const softSlots: Array<{
    contextIndex: number;
    fullEntry: { ref: string; content: string; indexOnly: false };
    metaSize: number;
  }> = [];
  for (const item of [
    ...index.filter((entry) => entry.tier === 'soft'),
    ...index.filter((entry) => entry.tier === 'index'),
  ]) {
    const metaEntry = {
      ref: item.ref,
      content: item.metadata,
      indexOnly: true,
    };
    const metaSize = Buffer.byteLength(JSON.stringify(metaEntry));
    if (!tryAdmit(metaEntry)) continue;
    if (item.tier === 'soft') {
      softSlots.push({
        contextIndex: context.length - 1,
        fullEntry: {
          ref: item.ref,
          content: item.fullContent,
          indexOnly: false,
        },
        metaSize,
      });
    }
  }
  for (const slot of softSlots) {
    const extraBytes =
      Buffer.byteLength(JSON.stringify(slot.fullEntry)) - slot.metaSize;
    if (bytes + extraBytes <= MEMORY_IMPORT_BUDGET.contextBytes) {
      context[slot.contextIndex] = slot.fullEntry;
      bytes += extraBytes;
    }
  }
  return context;
}

function respectsImportScope(
  proposal: MemoryImportProposal,
  scope: Scope,
  harnessMode = false,
): boolean {
  if (scope !== 'user' && !harnessMode) return true;
  return proposal.documents.every((content) => {
    const type = parseAutoMemoryTopicDocument('import.md', content)?.type;
    if (!type) return false;
    return scope === 'user'
      ? type === 'user' || type === 'feedback'
      : type === 'project' || type === 'feedback' || type === 'reference';
  });
}

export class MemoryImportService {
  private readonly base = Storage.getRuntimeBaseDir();
  private readonly state = path.join(this.base, 'memory-import');
  private readonly owner: string;
  private readonly workers = new Map<string, Promise<void>>();
  private readonly controllers = new Map<string, AbortController>();
  constructor(private readonly options: ImportServiceOptions) {
    this.owner = digest(path.resolve(options.projectRoot));
  }
  private isStopped(): boolean {
    return this.options.shutdownSignal?.aborted === true;
  }
  private async readState<T>(file: string): Promise<T> {
    const relative = path.relative(this.base, path.dirname(file));
    if (relative.startsWith('..') || path.isAbsolute(relative))
      throw new Error('Import state escapes runtime.');
    let current = this.base;
    for (const part of ['', ...relative.split(path.sep).filter(Boolean)]) {
      if (part) current = path.join(current, part);
      const stat = await fs.lstat(current);
      if (!stat.isDirectory() || stat.isSymbolicLink())
        throw new Error('Invalid import state directory.');
    }
    return readJson<T>(file);
  }
  private taskDir(id: string): string {
    if (!/^[a-f0-9]{64}$/.test(id))
      throw new MemoryImportRequestError('Invalid import batch ID.');
    return path.join(this.state, 'batches', this.owner, id);
  }
  // Private sources must never be written into a Git checkout, even when a
  // runtime environment variable points into one. Admission (submit/retry via
  // prepare) and recovery both enforce this before any batch is kicked.
  private async assertRuntimeOutsideGit(): Promise<void> {
    let current = path.resolve(this.base);
    while (true) {
      if (await exists(path.join(current, '.git')))
        throw new Error(
          'Memory import requires a runtime directory outside Git checkouts.',
        );
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
    await fs.mkdir(this.base, { recursive: true, mode: 0o700 });
    current = await fs.realpath(this.base);
    while (true) {
      if (await exists(path.join(current, '.git')))
        throw new Error(
          'Memory import requires a private runtime outside Git checkouts.',
        );
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  private async prepare(): Promise<void> {
    this.options.assertActive();
    await this.assertRuntimeOutsideGit();
    await privateDirectory(
      path.join(this.state, 'batches', this.owner),
      this.base,
    );
  }
  private async locked<T>(
    directory: string,
    run: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    await privateDirectory(directory, this.base);
    const ownership = new AbortController();
    const parent = heldLocks.getStore();
    const held = parent
      ? AbortSignal.any([parent, ownership.signal])
      : ownership.signal;
    // Cancellation may persist a terminal status; losing ownership may not.
    const work = signal ? AbortSignal.any([signal, held]) : held;
    let release: (() => Promise<void>) | undefined;
    while (!release) {
      work.throwIfAborted();
      this.options.assertActive();
      try {
        release = await lockfile.lock(directory, {
          realpath: false,
          stale: 120_000,
          update: 10_000,
          retries: 0,
          onCompromised: () => {
            ownership.abort(new Error('Import lock lost.'));
          },
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ELOCKED') throw error;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    try {
      work.throwIfAborted();
      const result = await heldLocks.run(held, () => run(work));
      held.throwIfAborted();
      return result;
    } finally {
      try {
        if (!ownership.signal.aborted) await release();
      } finally {
        ownership.abort(new Error('Import lock released.'));
      }
    }
  }
  async submit(
    input: unknown,
    selections: unknown,
    key: unknown,
  ): Promise<ImportTask> {
    this.options.assertActive();
    const preview = previewSource(input);
    if (
      typeof key !== 'string' ||
      !/^[\w-]{1,128}$/.test(key) ||
      !Array.isArray(selections) ||
      !selections.length ||
      selections.length > 2048
    )
      throw new MemoryImportRequestError(
        'Provide an idempotency key and explicit non-empty selection.',
      );
    const seen = new Set<string>();
    const selected = selections
      .map((value: unknown) => {
        if (!value || typeof value !== 'object')
          throw new MemoryImportRequestError('Invalid selection.');
        const selection = value as ImportSelection;
        const section = preview.sections.find(
          (item) => item.id === selection.id && item.selectable,
        );
        if (
          !section ||
          seen.has(selection.id) ||
          !['project', 'user'].includes(selection.scope)
        )
          throw new MemoryImportRequestError(
            'Invalid, duplicate or unavailable section selection.',
          );
        seen.add(selection.id);
        return { ...section, scope: selection.scope };
      })
      .sort((a, b) => a.id.localeCompare(b.id));
    const retained = JSON.stringify({ sections: selected });
    if (Buffer.byteLength(retained) > 16 * 1024 * 1024)
      throw new MemoryImportRequestError(
        'Selected contextual source exceeds the retained snapshot limit.',
      );
    const requestDigest = digest(JSON.stringify(selected));
    const id = digest(`${this.owner}\0${key}`);
    await this.prepare();
    const dir = this.taskDir(id);
    return this.locked(
      path.join(this.state, 'admission', this.owner),
      async (signal) => {
        signal.throwIfAborted();
        this.options.assertActive();
        if (await exists(path.join(dir, 'task.json'))) {
          const task = await this.readState<StoredTask>(
            path.join(dir, 'task.json'),
          );
          if (task.requestDigest !== requestDigest)
            throw new MemoryImportRequestError(
              'Idempotency key was already used with a different selection.',
            );
          this.kick(id);
          return publicTask(task);
        }
        signal.throwIfAborted();
        this.options.assertActive();
        await privateDirectory(dir, this.base);
        await writeJson(path.join(dir, 'source.json'), { sections: selected });
        const now = new Date().toISOString();
        const task: StoredTask = {
          version: 1,
          kind: 'task',
          id,
          status: 'queued',
          createdAt: now,
          updatedAt: now,
          requestDigest,
          usage: { modelCalls: 0, reservedTokens: 0 },
          budget: {
            maxCalls: MEMORY_IMPORT_BUDGET.maxCalls,
            maxReservedTokens: MEMORY_IMPORT_BUDGET.maxReservedTokens,
          },
          items: selected.map((section) => ({
            id: section.id,
            scope: section.scope,
            status: 'pending',
          })),
        };
        await writeJson(path.join(dir, 'task.json'), task);
        this.kick(id);
        return publicTask(task);
      },
      this.options.shutdownSignal,
    );
  }
  private kick(id: string): void {
    if (this.isStopped() || this.workers.has(id)) return;
    // A worker owns its task lock independently of submit's admission lock.
    const worker = heldLocks
      .exit(() => this.run(id))
      .catch(() => {
        /* Durable state is retained for retry/recovery. */
      })
      .finally(() => {
        this.workers.delete(id);
        this.controllers.delete(id);
      });
    this.workers.set(id, worker);
    this.options.onWorkerStart?.(worker);
  }
  async recover(): Promise<void> {
    if (this.isStopped()) return;
    this.options.assertActive();
    const root = path.join(this.state, 'batches', this.owner);
    if (!(await exists(root))) return;
    await this.assertRuntimeOutsideGit();
    await privateDirectory(root, this.base);
    if (this.isStopped()) return;
    for (const id of (await fs.readdir(root)).filter((id) =>
      /^[a-f0-9]{64}$/.test(id),
    )) {
      if (this.isStopped()) return;
      // Isolate a damaged batch: one unreadable task must not stop the
      // recovery of its siblings. The damaged batch stays on disk for an
      // explicit retry/status call to report.
      const task = await this.readState<StoredTask>(
        path.join(this.taskDir(id), 'task.json'),
      ).catch(() => undefined);
      if (this.isStopped()) return;
      if (task && (task.status === 'running' || task.status === 'queued'))
        this.kick(id);
    }
  }
  async list(): Promise<ImportTask[]> {
    this.options.assertActive();
    const root = path.join(this.state, 'batches', this.owner);
    if (!(await exists(root))) return [];
    await privateDirectory(root, this.base);
    const result: ImportTask[] = [];
    for (const id of (await fs.readdir(root)).filter((id) =>
      /^[a-f0-9]{64}$/.test(id),
    )) {
      // Skip a damaged batch rather than failing the whole listing; its
      // explicit status call still reports the storage failure.
      const task = await this.get(id).catch(() => undefined);
      if (task) result.push(task);
    }
    return result.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  async get(id: string): Promise<ImportTask> {
    this.options.assertActive();
    const task = await this.readState<StoredTask>(
      path.join(this.taskDir(id), 'task.json'),
    ).catch((cause: unknown) => {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT')
        throw new MemoryImportNotFoundError('Import batch not found.', {
          cause,
        });
      throw cause;
    });
    if (
      task.status !== 'completed' &&
      (await exists(path.join(this.taskDir(id), 'cancel.json')))
    )
      task.status = 'cancelled';
    return publicTask(task);
  }

  async source(id: string, sectionId: string): Promise<ImportSection> {
    await this.get(id);
    const source = await this.readState<RetainedSource>(
      path.join(this.taskDir(id), 'source.json'),
    );
    const section = source.sections.find((item) => item.id === sectionId);
    if (!section)
      throw new MemoryImportRequestError(
        'Source section not found in this batch.',
      );
    return section;
  }
  async cancel(id: string): Promise<ImportTask> {
    this.options.assertActive();
    this.controllers.get(id)?.abort();
    const task = await this.get(id);
    if (task.status === 'completed') return task;
    await writeJson(path.join(this.taskDir(id), 'cancel.json'), {
      cancelled: true,
    });
    this.controllers.get(id)?.abort();
    await this.workers.get(id);
    return this.get(id);
  }

  async retry(id: string): Promise<ImportTask> {
    await this.get(id);
    await this.prepare();
    // A worker registered by submit() or a previous retry is still running:
    // wait for it instead of returning early, otherwise explicit retry loses
    // the race and failed items stay unpromoted.
    await this.workers.get(id);
    const dir = this.taskDir(id);
    const result = await this.locked(
      dir,
      async (signal) => {
        signal.throwIfAborted();
        this.options.assertActive();
        const task = await this.readState<StoredTask>(
          path.join(dir, 'task.json'),
        );
        if (task.status === 'completed') return publicTask(task);
        signal.throwIfAborted();
        this.options.assertActive();
        await fs.rm(path.join(dir, 'cancel.json'), { force: true });
        for (const item of task.items)
          if (item.status === 'failed') {
            item.status = 'pending';
            delete item.reason;
          }
        task.status = 'queued';
        task.updatedAt = new Date().toISOString();
        await writeJson(path.join(dir, 'task.json'), task);
        return publicTask(task);
      },
      this.options.shutdownSignal,
    );
    this.kick(id);
    return result;
  }
  async idle(id: string): Promise<ImportTask> {
    await this.workers.get(id);
    return this.get(id);
  }
  private async run(id: string): Promise<void> {
    const dir = this.taskDir(id);
    const controller = new AbortController();
    this.controllers.set(id, controller);
    const runSignal = this.options.shutdownSignal
      ? AbortSignal.any([controller.signal, this.options.shutdownSignal])
      : controller.signal;
    await this.locked(
      dir,
      async (signal) => {
        if (this.isStopped()) return;
        const task = await this.readState<StoredTask>(
          path.join(dir, 'task.json'),
        );
        if (this.isStopped() || !['queued', 'running'].includes(task.status))
          return;
        const source = await this.readState<RetainedSource>(
          path.join(dir, 'source.json'),
        );
        if (this.isStopped()) return;
        if (!task.usage) {
          task.usage = { modelCalls: 0, reservedTokens: 0 };
          task.budget = { maxCalls: 0, maxReservedTokens: 0 };
        }
        task.budget ??= { maxCalls: 0, maxReservedTokens: 0 };
        task.status = 'running';
        await writeJson(path.join(dir, 'task.json'), task);
        for (const section of packMemoryImportSections(
          source.sections,
        ).flat()) {
          const item = task.items.find((item) => item.id === section.id)!;
          if (item.status !== 'pending') continue;
          if (await exists(path.join(dir, 'cancel.json'))) controller.abort();
          if (controller.signal.aborted) break;
          if (this.isStopped()) return;
          try {
            this.options.assertActive();
            Object.assign(
              item,
              await this.importSection(
                section,
                id,
                signal,
                (before, ledger, proposalSignal) =>
                  this.prepareProposal(
                    section,
                    source,
                    task,
                    before,
                    ledger,
                    proposalSignal,
                  ),
                async () => {
                  if (await exists(path.join(dir, 'cancel.json')))
                    controller.abort();
                  controller.signal.throwIfAborted();
                  signal.throwIfAborted();
                  this.options.assertActive();
                },
              ),
            );
          } catch (error) {
            if (this.isStopped()) return;
            if (controller.signal.aborted) break;
            item.status = 'failed';
            item.reason =
              error instanceof ImportBudgetError ||
              error instanceof ImportContextError
                ? error.message
                : 'Import could not finish. Existing memories were preserved; retry after resolving runtime, model or storage availability.';
          }
          if (this.isStopped()) return;
          task.updatedAt = new Date().toISOString();
          await writeJson(path.join(dir, 'task.json'), task);
        }
        if (this.isStopped()) return;
        task.status = controller.signal.aborted
          ? 'cancelled'
          : task.items.some((item) => item.status === 'failed')
            ? 'partial'
            : 'completed';
        task.updatedAt = new Date().toISOString();
        await writeJson(path.join(dir, 'task.json'), task);
      },
      runSignal,
    );
  }
  private async prepareProposal(
    section: ImportSection & { scope: Scope },
    source: RetainedSource,
    task: StoredTask,
    before: { existing: MemoryImportModelInput['existing'] },
    ledger: Ledger,
    signal: AbortSignal,
  ): Promise<MemoryImportProposal> {
    const dir = this.taskDir(task.id);
    const journalFile = path.join(dir, 'proposals.json');
    const journals = (await exists(journalFile))
      ? await this.readState<PreparedBatch[]>(journalFile)
      : [];
    let journal = journals.find(
      (entry) =>
        entry.scope === section.scope &&
        entry.sections.some((item) => item.id === section.id),
    );
    if (
      journal &&
      !respectsImportScope(
        journal.proposal.items.find((item) => item.id === section.id)!,
        section.scope,
        this.isHarnessTarget(),
      )
    ) {
      // Older tasks could retain a response before enforcing its scope. Keep
      // sibling decisions and their baseline; only the invalid item is retried.
      journal.sections = journal.sections.filter(
        (item) => item.id !== section.id,
      );
      journal.proposal.items = journal.proposal.items.filter(
        (item) => item.id !== section.id,
      );
      if (!journal.sections.length)
        journals.splice(journals.indexOf(journal), 1);
      await writeJson(journalFile, journals);
      journal = undefined;
    }
    if (!journal) {
      const eligible = source.sections.filter(
        (candidate) =>
          candidate.scope === section.scope &&
          candidate.groupId === section.groupId &&
          task.items.some(
            (item) => item.id === candidate.id && item.status === 'pending',
          ) &&
          !ledger[candidate.id] &&
          !journals.some((entry) =>
            entry.sections.some((item) => item.id === candidate.id),
          ),
      );
      const batch = packMemoryImportSections(eligible).find((items) =>
        items.some((item) => item.id === section.id),
      );
      if (!batch) throw new Error('Source batch is unavailable.');
      const input: MemoryImportModelInput = {
        scope: section.scope,
        sources: batch.map(({ id, content }) => ({ id, content })),
        existing: selectImportContext(
          before.existing,
          batch.map((item) => item.content),
          this.options.target?.layout === 'harness',
        ),
      };
      const reserved = memoryImportReservation(input);
      if (
        task.usage.modelCalls >=
          Math.min(task.budget.maxCalls, MEMORY_IMPORT_BUDGET.maxCalls) ||
        task.usage.reservedTokens + reserved >
          Math.min(
            task.budget.maxReservedTokens,
            MEMORY_IMPORT_BUDGET.maxReservedTokens,
          )
      )
        throw new ImportBudgetError(
          'Import budget exhausted. Retry preserves this budget; split remaining sources into an explicitly confirmed new task.',
        );
      signal.throwIfAborted();
      task.usage.modelCalls++;
      task.usage.reservedTokens += reserved;
      await writeJson(path.join(dir, 'task.json'), task);
      let proposal: MemoryImportBatchProposal;
      try {
        proposal = validateMemoryImportBatchProposal(
          await abortable(signal, () => this.options.propose(input, signal)),
          batch.map((item) => item.id),
        );
        if (
          proposal.items.some(
            (item) =>
              !respectsImportScope(item, section.scope, this.isHarnessTarget()),
          )
        )
          throw new ImportContextError(
            section.scope === 'user'
              ? 'Model returned project knowledge for user memory. Retry to request a scope-valid response; consumed budget is retained.'
              : 'Model returned user-only knowledge for project memory. Retry to request a scope-valid response; consumed budget is retained.',
          );
      } catch (error) {
        if (!signal.aborted)
          for (const item of task.items)
            if (batch.some((section) => section.id === item.id)) {
              item.status = 'failed';
              item.reason =
                'Model batch failed validation or execution; explicit retry retains its consumed budget.';
            }
        throw error;
      }
      signal.throwIfAborted();
      journal = {
        scope: section.scope,
        sections: batch.map((item) => ({
          id: item.id,
          key: item.id,
        })),
        baseline: before.existing.map((item) => ({
          ref: item.ref,
          digest: digest(item.content),
        })),
        proposal,
      };
      journals.push(journal);
      await writeJson(journalFile, journals);
    }
    const expected = new Map(
      journal.baseline.map((item) => [item.ref, item.digest]),
    );
    const root = this.targetRoot(section.scope);
    const scopeState = path.join(this.state, 'scopes', digest(root));
    for (const record of Object.values(ledger)) {
      if (record.phase === 'committed') {
        for (const output of record.outputs) {
          const ref = `${section.scope}:${output.relativePath}`;
          if (!expected.has(ref)) expected.set(ref, output.digest);
        }
      } else if (this.isHarnessTarget()) {
        const landed = await this.landedIntentOutputs(
          scopeState,
          root,
          record,
          section.scope,
        );
        for (const output of record.outputs) {
          if (!landed.has(output.relativePath)) continue;
          const ref = `${section.scope}:${output.relativePath}`;
          if (!expected.has(ref)) expected.set(ref, output.digest);
        }
      }
    }
    if (
      expected.size !== before.existing.length ||
      before.existing.some(
        (item) => expected.get(item.ref) !== digest(item.content),
      )
    )
      return {
        decision: 'conflict',
        reason:
          'Existing memory changed since this batch was consolidated; retained proposals cannot overwrite edits or restore forgotten knowledge.',
        documents: [],
      };
    return journal.proposal.items.find((item) => item.id === section.id)!;
  }
  private isHarnessTarget(): boolean {
    return this.options.target?.layout === 'harness';
  }
  private targetRoot(scope: Scope): string {
    if (this.options.target) {
      return scope === 'user'
        ? this.options.target.userDir
        : this.options.target.projectDir;
    }
    return scope === 'user'
      ? getUserAutoMemoryRoot()
      : getImportedProjectMemoryRoot(this.options.projectRoot, true);
  }
  private async resolveOutputFile(
    root: string,
    relativePath: string,
    scope: Scope = 'project',
  ): Promise<string | undefined> {
    if (!this.isHarnessTarget()) {
      return resolveTrustedMemoryFile(
        root,
        getMemoryRootTrustedAnchor(root),
        relativePath,
      );
    }
    if (
      path.isAbsolute(relativePath) ||
      relativePath.includes('..') ||
      relativePath.includes('/') ||
      relativePath.includes('\\')
    ) {
      return undefined;
    }
    try {
      const rootStat = await fs.lstat(root);
      if (rootStat.isSymbolicLink()) {
        if (scope !== 'user') return undefined;
        const targetStat = await fs.stat(root);
        if (!targetStat.isDirectory()) return undefined;
      } else if (!rootStat.isDirectory()) {
        return undefined;
      }
      const rootReal = await fs.realpath(root);
      const filePath = path.join(rootReal, relativePath);
      const fileStat = await fs.lstat(filePath);
      if (fileStat.isSymbolicLink() || !fileStat.isFile()) return undefined;
      const fileReal = await fs.realpath(filePath);
      const rel = path.relative(rootReal, fileReal);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        return undefined;
      }
      return fileReal;
    } catch {
      return undefined;
    }
  }
  private async prepareHarnessPublishDir(
    root: string,
    scope: Scope,
    anchor: string,
  ): Promise<string> {
    if (scope === 'user') {
      const stat = await fs.lstat(root).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT')
          return undefined;
        throw error;
      });
      if (stat) {
        if (stat.isSymbolicLink()) {
          const targetStat = await fs.stat(root).catch(() => undefined);
          if (!targetStat?.isDirectory()) {
            throw new ImportContextError(
              'User memory root symlink must point to a directory.',
            );
          }
          return fs.realpath(root);
        }
        if (!stat.isDirectory()) {
          throw new ImportContextError('Memory root must be a directory.');
        }
        return fs.realpath(root);
      }
    }
    const anchorStat = await fs.lstat(anchor).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    });
    let anchorReal: string;
    if (anchorStat) {
      if (anchorStat.isSymbolicLink()) {
        const targetStat = await fs.stat(anchor).catch(() => undefined);
        if (!targetStat?.isDirectory()) {
          throw new ImportContextError(
            'Memory config home symlink must point to a directory.',
          );
        }
        anchorReal = await fs.realpath(anchor);
      } else if (anchorStat.isDirectory()) {
        anchorReal = await fs.realpath(anchor);
      } else {
        throw new ImportContextError('Memory config home must be a directory.');
      }
    } else {
      await fs.mkdir(anchor, { mode: 0o700, recursive: true });
      anchorReal = await fs.realpath(anchor);
    }
    const rel = path.relative(anchor, root);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error('Import path escapes runtime.');
    }
    const targetDir = rel ? path.join(anchorReal, rel) : anchorReal;
    await privateDirectory(targetDir, anchorReal);
    return fs.realpath(targetDir);
  }
  private async assertHarnessIndexSafe(rootReal: string): Promise<boolean> {
    const indexPath = path.join(rootReal, 'MEMORY.md');
    const stat = await fs.lstat(indexPath).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    });
    if (stat && (stat.isSymbolicLink() || !stat.isFile())) {
      throw new ImportContextError(
        'Memory import does not support a symlinked MEMORY.md index.',
      );
    }
    return Boolean(stat);
  }
  private async landedIntentOutputs(
    scopeState: string,
    root: string,
    record: LedgerRecord,
    scope: Scope,
  ): Promise<Set<string>> {
    const landed = new Set<string>();
    if (record.outputs.length === 0) return landed;
    const stage = record.stage ? path.join(scopeState, record.stage) : '';
    if (!stage || !(await exists(stage))) {
      for (const output of record.outputs) {
        landed.add(output.relativePath);
      }
      return landed;
    }
    for (const output of record.outputs) {
      const stagedFile = path.join(stage, path.basename(output.relativePath));
      if (!(await exists(stagedFile))) {
        // moveFileAcrossFs removes the staged copy upon landing, so its
        // absence proves this output landed even if later edited or deleted.
        landed.add(output.relativePath);
        continue;
      }
      const file = await this.resolveOutputFile(
        root,
        output.relativePath,
        scope,
      );
      if (file && digest(await fs.readFile(file, 'utf8')) === output.digest) {
        landed.add(output.relativePath);
      }
    }
    return landed;
  }
  private async hasPublishedRecord(
    scopeState: string,
    root: string,
    sourceId: string,
    record: LedgerRecord,
    scope: Scope = 'project',
  ): Promise<boolean> {
    if (!this.isHarnessTarget()) {
      return exists(path.join(root, 'imported', sourceId));
    }
    return (
      (await this.landedIntentOutputs(scopeState, root, record, scope)).size > 0
    );
  }
  private async updateIndexForOutputs(
    root: string,
    scope: Scope,
    outputs: LedgerRecord['outputs'],
  ): Promise<void> {
    if (!this.isHarnessTarget()) {
      await rebuildAutoMemoryIndexAtRoot(root, scope);
      return;
    }
    if (outputs.length === 0) return;
    const rootReal = await fs.realpath(root);
    const indexPath = path.join(rootReal, 'MEMORY.md');
    const resolvedEntries: Array<{
      relativePath: string;
      entry: string;
      matcher: RegExp;
    }> = [];
    for (const output of outputs) {
      const file = await this.resolveOutputFile(
        root,
        output.relativePath,
        scope,
      );
      if (!file) continue;
      const raw = await fs.readFile(file, 'utf8');
      const parsed = parseExistingMemoryDocument(
        raw,
        true,
        output.relativePath,
      );
      const title = sanitizeHarnessIndexText(
        parsed?.title || path.basename(output.relativePath, '.md'),
      );
      const description = sanitizeHarnessIndexText(
        parsed?.description || title,
      );
      const entry = `- [${title}](${output.relativePath}) — ${description}`;
      const escaped = output.relativePath.replace(
        /[.*+?^${}()|[\]\\]/g,
        '\\$&',
      );
      resolvedEntries.push({
        relativePath: output.relativePath,
        entry,
        matcher: new RegExp(`\\]\\(${escaped}\\)`),
      });
    }
    if (resolvedEntries.length === 0) return;

    await withHarnessMemoryIndexLock(rootReal, async () => {
      for (
        let attempt = 0;
        attempt < HARNESS_INDEX_CAS_MAX_ATTEMPTS;
        attempt++
      ) {
        const hasIndex = await this.assertHarnessIndexSafe(rootReal);
        const current = hasIndex ? await fs.readFile(indexPath, 'utf8') : '';
        const beforeHash = digest(current);
        const lines = current.split(/\r?\n/);
        while (lines.length > 0 && lines[lines.length - 1]!.trim() === '') {
          lines.pop();
        }
        const newEntries: string[] = [];
        for (const { entry, matcher } of resolvedEntries) {
          const idx = lines.findIndex((line) => matcher.test(line));
          if (idx >= 0) {
            lines[idx] = entry;
          } else {
            newEntries.push(entry);
          }
        }
        if (newEntries.length > 0) {
          const candidate = [...lines, ...newEntries];
          const fitsInLoadedWindow =
            candidate.length <= 200 &&
            Buffer.byteLength(candidate.join('\n'), 'utf8') <= 25_000;
          if (fitsInLoadedWindow) {
            lines.push(...newEntries);
          } else {
            lines.unshift(...newEntries);
          }
        }
        const next = lines.length > 0 ? `${lines.join('\n')}\n` : '';
        heldLocks.getStore()?.throwIfAborted();
        const tmp = path.join(rootReal, `.MEMORY.md.${randomUUID()}.tmp`);
        await fs.writeFile(tmp, next, { mode: 0o600, flag: 'wx' });
        try {
          heldLocks.getStore()?.throwIfAborted();
          const latestHasIndex = await this.assertHarnessIndexSafe(rootReal);
          const latest = latestHasIndex
            ? await fs.readFile(indexPath, 'utf8')
            : '';
          if (digest(latest) !== beforeHash) {
            await fs.rm(tmp, { force: true }).catch(() => {});
            if (attempt === HARNESS_INDEX_CAS_MAX_ATTEMPTS - 1) {
              throw new Error('MEMORY.md changed concurrently during update.');
            }
            continue;
          }
          await fs.rename(tmp, indexPath);
          return;
        } finally {
          await fs.rm(tmp, { force: true }).catch(() => {});
        }
      }
    });
  }
  private async snapshot(scope: Scope): Promise<{
    version: string;
    existing: MemoryImportModelInput['existing'];
  }> {
    if (this.isHarnessTarget()) {
      const dir = this.targetRoot(scope);
      if (!(await exists(dir))) {
        return { version: digest('[]'), existing: [] };
      }
      const stat = await fs.lstat(dir);
      if (stat.isSymbolicLink()) {
        if (scope !== 'user') {
          throw new ImportContextError(
            'Memory import does not support a symlinked memory root. Use a non-symlink memory root before retrying; existing memories were not changed.',
          );
        }
        const targetStat = await fs.stat(dir).catch(() => undefined);
        if (!targetStat?.isDirectory()) {
          throw new ImportContextError(
            'User memory root symlink must point to a directory.',
          );
        }
      } else if (!stat.isDirectory()) {
        throw new ImportContextError(
          'Memory import does not support a symlinked memory root. Use a non-symlink memory root before retrying; existing memories were not changed.',
        );
      }
      const dirReal = await fs.realpath(dir);
      const entries = (await fs.readdir(dirReal)).filter(
        (name) =>
          name.endsWith('.md') && name !== 'MEMORY.md' && !name.startsWith('.'),
      );
      const existing: MemoryImportModelInput['existing'] = [];
      for (const name of entries) {
        const filePath = path.join(dirReal, name);
        const fileStat = await fs.lstat(filePath).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            return undefined;
          }
          throw error;
        });
        if (!fileStat || fileStat.isSymbolicLink() || !fileStat.isFile()) {
          continue;
        }
        const content = await fs
          .readFile(filePath, 'utf8')
          .catch((error: unknown) => {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
              return undefined;
            }
            throw error;
          });
        if (content === undefined) continue;
        existing.push({
          ref: `${scope}:${name}`,
          content,
        });
      }
      existing.sort((a, b) => a.ref.localeCompare(b.ref));
      return { version: digest(JSON.stringify(existing)), existing };
    }
    const snapshot = await scanAutoMemorySnapshot(this.options.projectRoot, {
      scopes: [scope],
      trustedProject: true,
      uncapped: true,
    });
    if (!snapshot.sourceStatus.complete)
      throw new Error('Existing memory scan is incomplete.');
    const existing: MemoryImportModelInput['existing'] = [];
    for (const doc of snapshot.docs)
      existing.push({
        ref: `${scope}:${doc.relativePath}`,
        content: await fs.readFile(doc.filePath, 'utf8'),
      });
    existing.sort((a, b) => a.ref.localeCompare(b.ref));
    return { version: digest(JSON.stringify(existing)), existing };
  }
  private async importSection(
    section: ImportSection & { scope: Scope },
    batchId: string,
    signal: AbortSignal,
    propose: (
      before: { existing: MemoryImportModelInput['existing'] },
      ledger: Ledger,
      signal: AbortSignal,
    ) => Promise<MemoryImportProposal>,
    assertCommit: () => Promise<void>,
  ): Promise<ImportItemResult> {
    const root = this.targetRoot(section.scope);
    const harnessMode = this.isHarnessTarget();
    const publishAnchor = this.options.target?.anchorDir ?? this.base;
    const scopeState = path.join(this.state, 'scopes', digest(root));
    return this.locked(
      scopeState,
      async (signal) => {
        signal.throwIfAborted();
        this.options.assertActive();
        if (
          (!harnessMode || section.scope !== 'user') &&
          (await exists(root)) &&
          (await fs.lstat(root)).isSymbolicLink()
        )
          throw new ImportContextError(
            'Memory import does not support a symlinked memory root. Use a non-symlink memory root before retrying; existing memories were not changed.',
          );
        const ledgerPath = path.join(scopeState, 'ledger.json');
        const ledger: Ledger = (await exists(ledgerPath))
          ? await this.readState(ledgerPath)
          : {};
        const key = section.id;
        let previous: LedgerRecord | undefined = ledger[key];
        const discardUnpublishedIntent = async (stage: string) => {
          signal.throwIfAborted();
          this.options.assertActive();
          delete ledger[key];
          await writeJson(ledgerPath, ledger);
          heldLocks.getStore()?.throwIfAborted();
          await fs.rm(stage, { recursive: true, force: true });
        };
        const outcome = (
          status: ImportItemResult['status'],
          reason?: string,
        ): ImportItemResult => ({
          id: section.id,
          scope: section.scope,
          status,
          ...(reason ? { reason } : {}),
        });
        if (previous?.phase === 'intent') {
          const stage = path.join(scopeState, previous.stage);
          if (
            (await exists(stage)) &&
            !(await this.hasPublishedRecord(
              scopeState,
              root,
              key,
              previous,
              section.scope,
            )) &&
            (await this.snapshot(section.scope)).version !==
              previous.memoryVersion
          ) {
            await discardUnpublishedIntent(stage);
            previous = undefined;
          }
        }
        if (previous) {
          const stage = path.join(scopeState, previous.stage);
          if (harnessMode) {
            if (previous.phase === 'intent' && (await exists(stage))) {
              for (const output of previous.outputs) {
                const stagedFile = path.join(
                  stage,
                  path.basename(output.relativePath),
                );
                if (
                  (await exists(stagedFile)) &&
                  digest(await fs.readFile(stagedFile, 'utf8')) !==
                    output.digest
                )
                  throw new Error('Invalid staged import.');
              }
              signal.throwIfAborted();
              this.options.assertActive();
              const rootReal = await this.prepareHarnessPublishDir(
                root,
                section.scope,
                publishAnchor,
              );
              await this.assertHarnessIndexSafe(rootReal);
              signal.throwIfAborted();
              this.options.assertActive();
              await assertCommit();
              heldLocks.getStore()?.throwIfAborted();
              let destinationConflict = false;
              for (const output of previous.outputs) {
                const stagedFile = path.join(
                  stage,
                  path.basename(output.relativePath),
                );
                const destination = path.join(rootReal, output.relativePath);
                if (await exists(destination)) {
                  const resolved = await this.resolveOutputFile(
                    root,
                    output.relativePath,
                    section.scope,
                  );
                  if (
                    !resolved ||
                    digest(await fs.readFile(resolved, 'utf8')) !==
                      output.digest
                  ) {
                    destinationConflict = true;
                    break;
                  }
                } else if (!(await exists(stagedFile))) {
                  destinationConflict = true;
                  break;
                }
              }
              if (!destinationConflict) {
                for (const output of previous.outputs) {
                  const stagedFile = path.join(
                    stage,
                    path.basename(output.relativePath),
                  );
                  const destination = path.join(rootReal, output.relativePath);
                  if (
                    (await exists(stagedFile)) &&
                    !(await exists(destination))
                  ) {
                    await moveFileAcrossFs(stagedFile, destination);
                  }
                }
                await fs.rm(stage, { recursive: true, force: true });
              }
            }
          } else {
            const destination = path.join(root, 'imported', key);
            if (
              previous.phase === 'intent' &&
              (await exists(stage)) &&
              !(await exists(destination))
            ) {
              for (const output of previous.outputs) {
                const file = path.join(
                  stage,
                  path.basename(output.relativePath),
                );
                if (digest(await fs.readFile(file, 'utf8')) !== output.digest)
                  throw new Error('Invalid staged import.');
              }
              signal.throwIfAborted();
              this.options.assertActive();
              await privateDirectory(path.join(root, 'imported'), this.base);
              signal.throwIfAborted();
              this.options.assertActive();
              await assertCommit();
              heldLocks.getStore()?.throwIfAborted();
              await fs.rename(stage, destination);
            }
          }
          for (const output of previous.outputs) {
            const file = await this.resolveOutputFile(
              root,
              output.relativePath,
              section.scope,
            );
            if (
              !file ||
              digest(await fs.readFile(file, 'utf8')) !== output.digest
            )
              return outcome(
                'conflict',
                'Previously imported memory was edited or forgotten; it will not be restored.',
              );
          }
          previous.phase = 'committed';
          await writeJson(ledgerPath, ledger);
          await this.updateIndexForOutputs(
            root,
            section.scope,
            previous.outputs,
          );
          if (previous.batchId === batchId)
            return {
              ...previous.outcome,
              id: section.id,
              scope: section.scope,
            };
          return outcome(
            previous.outcome.status === 'added'
              ? 'duplicate'
              : previous.outcome.status,
            'This source has already been processed.',
          );
        }
        const before = await this.snapshot(section.scope);
        const proposal = await propose(before, ledger, signal);
        signal.throwIfAborted();
        this.options.assertActive();
        if ((await this.snapshot(section.scope)).version !== before.version)
          return outcome(
            'conflict',
            'Existing memory changed during consolidation; preview and retry the source.',
          );
        await assertCommit();
        if (proposal.decision === 'conflict')
          return outcome('conflict', proposal.reason);
        if (proposal.decision !== 'new') {
          const result = outcome(
            proposal.decision === 'skip' ? 'skipped' : 'duplicate',
            proposal.reason,
          );
          ledger[key] = {
            batchId,
            phase: 'committed',
            outputs: [],
            stage: '',
            outcome: result,
          };
          await writeJson(ledgerPath, ledger);
          return result;
        }
        const documents: string[] = [];
        for (const content of new Set(proposal.documents)) {
          const parsed = parseAutoMemoryTopicDocument('import.md', content);
          if (!parsed) throw new Error('Invalid native memory.');
          if (
            section.scope === 'user' &&
            parsed.type !== 'user' &&
            parsed.type !== 'feedback'
          )
            throw new Error(
              'Project knowledge cannot be imported into user memory.',
            );
          if (
            harnessMode &&
            section.scope === 'project' &&
            parsed.type === 'user'
          )
            throw new Error(
              'User-only knowledge cannot be imported into project memory.',
            );
          const bodyDigest = digest(parsed.body.trim());
          for (const [sourceId, record] of Object.entries(ledger)) {
            const matchingOutputs = record.outputs.filter(
              (output) => output.bodyDigest === bodyDigest,
            );
            if (matchingOutputs.length > 0) {
              let outputsToCheck = record.outputs;
              if (record.phase === 'intent') {
                if (harnessMode) {
                  // In harness mode, a partially published intent may have
                  // landed output 0 (removing its stage copy) while output 1
                  // remained staged. Check only matching outputs that actually
                  // landed, so edited/deleted landed outputs still conflict
                  // while unpublished outputs do not block unrelated imports.
                  const landed = await this.landedIntentOutputs(
                    scopeState,
                    root,
                    record,
                    section.scope,
                  );
                  if (landed.size === 0) continue;
                  outputsToCheck = matchingOutputs.filter((output) =>
                    landed.has(output.relativePath),
                  );
                  if (outputsToCheck.length === 0) continue;
                } else if (
                  !(await this.hasPublishedRecord(
                    scopeState,
                    root,
                    sourceId,
                    record,
                    section.scope,
                  ))
                ) {
                  continue;
                }
              }
              for (const output of outputsToCheck) {
                const file = await this.resolveOutputFile(
                  root,
                  output.relativePath,
                  section.scope,
                );
                if (
                  !file ||
                  digest(await fs.readFile(file, 'utf8')) !== output.digest
                )
                  return outcome(
                    'conflict',
                    'Previously edited or forgotten imported knowledge cannot be recreated.',
                  );
              }
            }
          }
          if (
            before.existing.some(
              (existing) =>
                parseExistingMemoryDocument(
                  existing.content,
                  harnessMode,
                )?.body.trim() === parsed.body.trim(),
            )
          )
            continue;
          if (
            !documents.some(
              (existing) =>
                parseAutoMemoryTopicDocument(
                  'new.md',
                  existing,
                )?.body.trim() === parsed.body.trim(),
            )
          )
            documents.push(content);
        }
        if (!documents.length) {
          const result = outcome(
            'duplicate',
            'All proposed knowledge already exists.',
          );
          ledger[key] = {
            batchId,
            phase: 'committed',
            outputs: [],
            stage: '',
            outcome: result,
          };
          await writeJson(ledgerPath, ledger);
          return result;
        }
        const stageName = `stage-${key}`;
        const stage = path.join(scopeState, stageName);
        if (await exists(stage)) {
          await privateDirectory(stage, this.base);
          await fs.rm(stage, { recursive: true });
        }
        await privateDirectory(stage, this.base);
        const outputs: LedgerRecord['outputs'] = [];
        for (const [index, content] of documents.entries()) {
          const filename = harnessMode
            ? `imported-${key}-${index}.md`
            : `${index}.md`;
          await fs.writeFile(path.join(stage, filename), content, {
            flag: 'wx',
            mode: 0o600,
          });
          outputs.push({
            relativePath: harnessMode
              ? filename
              : `imported/${key}/${filename}`,
            digest: digest(content),
            bodyDigest: digest(
              parseAutoMemoryTopicDocument('import.md', content)!.body.trim(),
            ),
          });
        }
        const result = {
          ...outcome('added', proposal.reason),
          refs: outputs.map(
            (output) => `${section.scope}:${output.relativePath}`,
          ),
        };
        ledger[key] = {
          batchId,
          phase: 'intent',
          outputs,
          stage: stageName,
          memoryVersion: before.version,
          outcome: result,
        };
        await writeJson(ledgerPath, ledger);
        signal.throwIfAborted();
        this.options.assertActive();
        const harnessRootReal = harnessMode
          ? await this.prepareHarnessPublishDir(
              root,
              section.scope,
              publishAnchor,
            )
          : undefined;
        if (harnessRootReal) {
          await this.assertHarnessIndexSafe(harnessRootReal);
        } else {
          await privateDirectory(path.join(root, 'imported'), publishAnchor);
        }
        signal.throwIfAborted();
        this.options.assertActive();
        if ((await this.snapshot(section.scope)).version !== before.version) {
          await discardUnpublishedIntent(stage);
          return outcome(
            'conflict',
            'Existing memory changed before publication.',
          );
        }
        await assertCommit();
        heldLocks.getStore()?.throwIfAborted();
        if (harnessRootReal) {
          const alreadyMatching = new Set<string>();
          for (const output of outputs) {
            const destination = path.join(harnessRootReal, output.relativePath);
            if (await exists(destination)) {
              const resolved = await this.resolveOutputFile(
                root,
                output.relativePath,
                section.scope,
              );
              if (
                resolved &&
                digest(await fs.readFile(resolved, 'utf8')) === output.digest
              ) {
                alreadyMatching.add(output.relativePath);
                continue;
              }
              throw new Error(
                `Imported memory destination already exists: ${output.relativePath}`,
              );
            }
          }
          // Partial publication is resumable through the intent recovery path;
          // do not unlink already-moved destinations on mid-loop failure because
          // moveFileAcrossFs already removed their staged copy.
          for (const output of outputs) {
            if (alreadyMatching.has(output.relativePath)) continue;
            const destination = path.join(harnessRootReal, output.relativePath);
            await moveFileAcrossFs(
              path.join(stage, path.basename(output.relativePath)),
              destination,
            );
          }
          await fs.rm(stage, { recursive: true, force: true });
        } else {
          await fs.rename(stage, path.join(root, 'imported', key));
        }
        ledger[key].phase = 'committed';
        await writeJson(ledgerPath, ledger);
        await this.updateIndexForOutputs(root, section.scope, outputs);
        return result;
      },
      signal,
    );
  }
}
