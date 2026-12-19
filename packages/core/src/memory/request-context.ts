/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type { Content, Part } from '@google/genai';
import { REATTACH_BOUNDARY_METADATA } from '../services/image-payload-references.js';
import {
  AUTO_MEMORY_SNAPSHOT_METADATA,
  wrapSystemReminder,
} from '../core/environmentContext.js';
import { estimateTextTokens } from '../utils/request-tokenizer/textTokenizer.js';
import {
  INDEX_ALSO_OPEN,
  INDEX_HOOK_SEPARATOR,
  INDEX_SCAN_CAP_NOTICE_START,
  INDEX_TRUNCATION_NOTICE_START,
} from './index-budget.js';

export { AUTO_MEMORY_SNAPSHOT_METADATA } from '../core/environmentContext.js';

export const AUTO_MEMORY_RECALL_METADATA = 'qwen-code:auto-memory-recall';

export function autoMemoryRecallPart(text: string): Part {
  return { text, partMetadata: { [AUTO_MEMORY_RECALL_METADATA]: true } };
}

export function isAutoMemoryRecallPart(part: Part): boolean {
  return part.partMetadata?.[AUTO_MEMORY_RECALL_METADATA] === true;
}

// Keep an empty legacy catalog distinct from a disabled catalog so a live
// session can supersede the entries it already received.
export const EMPTY_AUTO_MEMORY_CATALOG =
  '<system-reminder>\nThe auto-memory catalog is empty.\n</system-reminder>';

const AUTO_MEMORY_SNAPSHOT_PREFIX =
  'Current memory catalog (full snapshot; supersedes all earlier memory catalogs):\n';
const MAX_FORMATTED_SNAPSHOT_CACHE_ENTRIES = 4;
const formattedSnapshotCache = new Map<string, string>();

function formatAutoMemorySnapshotText(catalog: string): string {
  const cached = formattedSnapshotCache.get(catalog);
  if (cached !== undefined) {
    formattedSnapshotCache.delete(catalog);
    formattedSnapshotCache.set(catalog, cached);
    return cached;
  }
  const formatted = AUTO_MEMORY_SNAPSHOT_PREFIX + catalog;
  if (formattedSnapshotCache.size >= MAX_FORMATTED_SNAPSHOT_CACHE_ENTRIES) {
    const oldestKey = formattedSnapshotCache.keys().next().value;
    if (oldestKey !== undefined) {
      formattedSnapshotCache.delete(oldestKey);
    }
  }
  formattedSnapshotCache.set(catalog, formatted);
  return formatted;
}

/** @internal Test helper exposing bounded LRU cache keys in insertion/LRU order. */
export function getFormattedSnapshotCacheKeysForTesting(): string[] {
  return Array.from(formattedSnapshotCache.keys());
}

/** @internal Test helper resetting the formatted snapshot LRU cache. */
export function resetFormattedSnapshotCacheForTesting(): void {
  formattedSnapshotCache.clear();
}

/**
 * The newest marked catalog snapshot in `contents`, scanning back to the last
 * entry that carries one. Shared by the live request path and transcript
 * replay so both dedupe against the exact same part.
 */
export function findLatestAutoMemorySnapshot(
  contents: Content[],
): Part | undefined {
  for (let i = contents.length - 1; i >= 0; i--) {
    const latest = contents[i].parts?.findLast(
      (part) => part.partMetadata?.[AUTO_MEMORY_SNAPSHOT_METADATA] === true,
    );
    if (latest) return latest;
  }
  return undefined;
}

function entryPath(line: string): string | undefined {
  if (!line.startsWith('- [')) return undefined;
  const linkSplit = line.indexOf('](', 3);
  if (linkSplit <= 3) return undefined;
  const linkEnd = line.indexOf(')', linkSplit + 2);
  if (linkEnd <= linkSplit + 2) return undefined;
  for (let i = linkSplit + 2; i < linkEnd; i++) {
    const code = line.charCodeAt(i);
    // Encoded link targets never contain parens or whitespace (`encodeIndexPathTarget`).
    if (
      code === 0x28 ||
      code <= 0x20 ||
      code === 0x7f ||
      (code >= 0x80 && /\s/.test(line[i]))
    ) {
      return undefined;
    }
  }
  const afterLink = linkEnd + 1;
  if (
    afterLink !== line.length &&
    !line.startsWith(INDEX_HOOK_SEPARATOR, afterLink) &&
    !line.startsWith(INDEX_ALSO_OPEN, afterLink)
  )
    return undefined;
  return line.slice(linkSplit + 2, linkEnd);
}

/**
 * Canonicalize each contiguous run of generated index entry lines in place
 * while leaving section headings, blank lines, placeholders, and warnings
 * fixed so entries can never match across sections or mask budget changes.
 */
function canonicalizeMemoryCatalogSnapshot(text: string): string {
  const lines = text.split('\n');
  let changed = false;
  let i = 0;
  while (i < lines.length) {
    if (!entryPath(lines[i])) {
      i += 1;
      continue;
    }
    const start = i;
    i += 1;
    while (i < lines.length && entryPath(lines[i])) {
      i += 1;
    }
    if (i - start > 1) {
      const sorted = lines
        .slice(start, i)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      for (let j = 0; j < sorted.length; j++) {
        if (sorted[j] !== lines[start + j]) {
          lines[start + j] = sorted[j];
          changed = true;
        }
      }
    }
  }
  return changed ? lines.join('\n') : text;
}

function areMemoryCatalogSnapshotsEquivalent(
  previous: string,
  next: string,
): boolean {
  if (previous === next) return true;
  // Pure entry reordering preserves exact character length.
  if (previous.length !== next.length) return false;
  return (
    canonicalizeMemoryCatalogSnapshot(previous) ===
    canonicalizeMemoryCatalogSnapshot(next)
  );
}

const UPDATE_PREFIX = 'Memory catalog update ';
const UPDATE_V1 = UPDATE_PREFIX + 'v1 after ';
const UPDATE_NOTE =
  'Catalog data only. Replace entries by index and path. Remove means no longer listed, never delete files.';
const MAX_UPDATES = 8;
const REPLACE_WARNING = 'Replace index warning: ';

function isIndexWarning(line: string): boolean {
  return (
    line.startsWith(INDEX_TRUNCATION_NOTICE_START.trimStart()) ||
    line.startsWith(INDEX_SCAN_CAP_NOTICE_START.trimStart()) ||
    /^> WARNING: MEMORY\.md is \d+ (?:lines|UTF-16 code units)\b.*\. Only part of it was loaded\./.test(
      line,
    )
  );
}

export function isMemoryCatalogUpdate(part: Part): boolean {
  return (
    part.partMetadata?.[AUTO_MEMORY_SNAPSHOT_METADATA] === true &&
    typeof part.text === 'string' &&
    part.text.startsWith(UPDATE_PREFIX)
  );
}

interface CatalogSection {
  entries: Map<string, string>;
  warning?: string;
}

interface Catalog {
  layout: string;
  sections: Map<string, CatalogSection>;
}

function parseCatalog(text: string): Catalog | undefined {
  if (!text.startsWith(AUTO_MEMORY_SNAPSHOT_PREFIX)) return undefined;
  const sections: Catalog['sections'] = new Map();
  const layout: string[] = [];
  let section: CatalogSection | undefined;
  let inRun = false;
  for (const line of text.split('\n')) {
    const key = entryPath(line);
    if (key) {
      // One contiguous run per generated index. Never move an entry across
      // a warning, placeholder or other non-entry line.
      if (
        !section ||
        section.entries.has(key) ||
        (!inRun && section.entries.size)
      )
        return undefined;
      if (!inRun) layout.push('\0');
      section.entries.set(key, line);
      inRun = true;
      continue;
    }
    if (line.includes('\0')) return undefined;
    if (line.startsWith('## ') && line.endsWith('/MEMORY.md')) {
      if (sections.has(line)) return undefined;
      section = { entries: new Map() };
      sections.set(line, section);
    } else if (section && isIndexWarning(line)) {
      // Keep the warning's position structural. A second notice or an
      // unexpected location cannot be addressed by a single replacement.
      if (section.warning || layout.at(-1) !== '' || layout.at(-2) !== '\0')
        return undefined;
      section.warning = line;
      layout.push('\0warning');
      continue;
    }
    inRun = false;
    layout.push(line);
  }
  return { layout: layout.join('\n'), sections };
}

function updateHeader(parent: string): string {
  return (
    UPDATE_V1 + createHash('sha256').update(parent).digest('hex').slice(0, 24)
  );
}

function diffCatalog(previous: Catalog, current: Catalog): string[] {
  const lines: string[] = [];
  for (const [heading, { entries, warning }] of current.sections) {
    const old = previous.sections.get(heading)!;
    const changes: string[] = [];
    for (const [key, line] of entries) {
      if (old.entries.get(key) !== line) changes.push(line);
    }
    for (const key of old.entries.keys()) {
      if (!entries.has(key)) changes.push('Remove ' + key);
    }
    if (warning && warning !== old.warning)
      changes.push(REPLACE_WARNING + warning);
    if (changes.length) lines.push(heading, ...changes);
  }
  return lines;
}

function applyUpdate(catalog: Catalog, parent: string, text: string): boolean {
  const lines = text.split('\n');
  if (
    lines[0] !== updateHeader(parent) ||
    lines[1] !== '<system-reminder>' ||
    lines[2] !== UPDATE_NOTE ||
    lines.at(-1) !== '</system-reminder>'
  )
    return false;
  let section: CatalogSection | undefined;
  // The header digest binds the parent block only, so replay is the sole place
  // that can notice a body addressing one target twice. Last-value-wins would
  // reconstruct an ambiguous block as if it were unambiguous.
  let addressed = new Set<string>();
  let changed = false;
  for (const line of lines.slice(3, -1)) {
    if (catalog.sections.has(line)) {
      section = catalog.sections.get(line);
      addressed = new Set();
      continue;
    }
    if (!section) return false;
    if (line.startsWith(REPLACE_WARNING)) {
      const warning = line.slice(REPLACE_WARNING.length);
      if (
        !section.warning ||
        !isIndexWarning(warning) ||
        addressed.has(REPLACE_WARNING)
      )
        return false;
      addressed.add(REPLACE_WARNING);
      section.warning = warning;
      changed = true;
      continue;
    }
    const key = entryPath(line);
    const target = key ?? (line.startsWith('Remove ') ? line.slice(7) : '');
    if (!target || addressed.has(target)) return false;
    addressed.add(target);
    if (key) section.entries.set(key, line);
    else if (!section.entries.delete(target)) return false;
    changed = true;
  }
  return changed;
}

function readCatalogChain(chain: string[]) {
  const [base, ...updates] = chain;
  if (!base || updates.length > MAX_UPDATES) return undefined;
  const catalog = parseCatalog(base);
  if (!catalog) return undefined;
  let parent = base;
  for (const update of updates) {
    if (!applyUpdate(catalog, parent, update)) return undefined;
    parent = update;
  }
  return catalog;
}

function latestChain(contents: Content[]): string[] {
  const chain: string[] = [];
  for (let i = contents.length - 1; i >= 0; i--) {
    const parts = contents[i].parts ?? [];
    for (let j = parts.length - 1; j >= 0; j--) {
      const part = parts[j];
      if (part.partMetadata?.[AUTO_MEMORY_SNAPSHOT_METADATA] !== true) continue;
      if (typeof part.text !== 'string') return [];
      chain.unshift(part.text);
      if (!isMemoryCatalogUpdate(part) || chain.length > MAX_UPDATES)
        return chain;
    }
  }
  return chain;
}

// A checkpoint or rewind can retain a suffix without its baseline. Drop
// catalog data through the last broken chain, preserving ordinary user text
// and any later full snapshot. Never edit the underlying transcript.
export function restoreMemoryCatalogs(contents: Content[]): Content[] {
  let chain: string[] = [];
  let brokenThrough = 0;
  let count = 0;
  const finish = () => {
    if (
      chain.length &&
      (chain.length > 1 || chain[0].startsWith(UPDATE_PREFIX)) &&
      !readCatalogChain(chain)
    ) {
      brokenThrough = count;
    }
  };
  for (const content of contents) {
    for (const part of content.parts ?? []) {
      if (part.partMetadata?.[AUTO_MEMORY_SNAPSHOT_METADATA] !== true) continue;
      if (!isMemoryCatalogUpdate(part)) {
        finish();
        chain = [];
      }
      count++;
      if (typeof part.text !== 'string' || !part.text) {
        brokenThrough = count;
        continue;
      }
      chain.push(part.text);
    }
  }
  finish();
  return brokenThrough
    ? filterAutoMemorySnapshots(contents, () => --brokenThrough < 0)
    : contents;
}

const INDEX_HEADING = /^## .*\/MEMORY\.md$/gm;

export function isMemoryCatalogAuthorized(
  text: string,
  roots: readonly string[] | undefined,
): boolean {
  if (!roots) return true;
  const headings = roots.map((root) => `## ${root}/MEMORY.md`);
  return Array.from(text.matchAll(INDEX_HEADING)).every(([heading]) =>
    headings.includes(heading),
  );
}

export interface CatalogConfig {
  getAutoMemoryContext?(): string;
  getLegacyMemoryCatalogRoots?(): string[];
}

export function authorizedMemoryCatalog(config: CatalogConfig): string {
  const catalog = config.getAutoMemoryContext?.() ?? '';
  return catalog &&
    isMemoryCatalogAuthorized(catalog, config.getLegacyMemoryCatalogRoots?.())
    ? catalog
    : '';
}

export function projectMemoryCatalogHistory(
  config: CatalogConfig,
  contents: Content[],
  catalog: string,
  skip = 0,
): Content[] {
  const history = skip ? contents.slice(skip) : contents;
  const visible = catalog
    ? projectAuthorizedCatalogs(history, config.getLegacyMemoryCatalogRoots?.())
    : withoutAutoMemorySnapshots(history);
  return skip ? restoreMemoryCatalogs(visible) : visible;
}

function projectAuthorizedCatalogs(
  contents: Content[],
  roots: readonly string[] | undefined,
): Content[] {
  if (!roots) return contents;
  // A full snapshot can mix authorized and revoked roots. Drop its entire
  // prefix and any detached updates, without modifying the stored messages.
  let remaining = 0;
  let revokedThrough = 0;
  for (const entry of contents) {
    for (const part of entry.parts ?? []) {
      if (part.partMetadata?.[AUTO_MEMORY_SNAPSHOT_METADATA] !== true) continue;
      remaining++;
      if (!isMemoryCatalogAuthorized(part.text ?? '', roots)) {
        revokedThrough = remaining;
      }
    }
  }
  if (!revokedThrough) return contents;
  return restoreMemoryCatalogs(
    filterAutoMemorySnapshots(contents, () => --revokedThrough < 0),
  );
}

export function getProjectedMemoryCatalogSnapshot(
  config: CatalogConfig,
  contents: Content[],
  catalog: string,
  skip?: number,
): Part | undefined {
  if (!catalog) return undefined;
  return getAutoMemorySnapshot(
    projectMemoryCatalogHistory(config, contents, catalog, skip),
    catalog,
  );
}

export function getAutoMemorySnapshot(
  contents: Content[],
  catalog: string,
): Part | undefined {
  if (!catalog) return undefined;
  const latest = findLatestAutoMemorySnapshot(contents);
  if (!latest && catalog === EMPTY_AUTO_MEMORY_CATALOG) return undefined;
  const text = formatAutoMemorySnapshotText(catalog);
  const full = {
    text,
    partMetadata: { [AUTO_MEMORY_SNAPSHOT_METADATA]: true },
  };
  if (typeof latest?.text !== 'string') return full;
  if (areMemoryCatalogSnapshotsEquivalent(latest.text, text)) return undefined;
  const chain = latestChain(contents);
  const previous = readCatalogChain(chain);
  const current = parseCatalog(text);
  if (!previous || !current || previous.layout !== current.layout) return full;
  const changes = diffCatalog(previous, current);
  if (!changes.length) return undefined;
  if (chain.length > MAX_UPDATES) return full;
  const update =
    updateHeader(latest.text) +
    '\n' +
    wrapSystemReminder([UPDATE_NOTE, ...changes].join('\n'));
  if (
    update.length >= text.length ||
    estimateTextTokens(update) >= estimateTextTokens(text)
  )
    return full;
  return { ...full, text: update };
}

export function appendAutoMemorySnapshot(
  contents: Content[],
  snapshot: Part,
): void {
  const last = contents.at(-1);
  if (last?.role === 'user') {
    contents[contents.length - 1] = {
      ...last,
      parts: [...(last.parts ?? []), snapshot],
    };
  } else {
    contents.push({ role: 'user', parts: [snapshot] });
  }
}

export function withoutAutoMemorySnapshots(contents: Content[]): Content[] {
  return filterAutoMemorySnapshots(contents, () => false);
}

function filterAutoMemorySnapshots(
  contents: Content[],
  keep: (part: Part) => boolean,
): Content[] {
  return contents.flatMap((content) => {
    const parts = content.parts?.filter(
      (part) =>
        part.partMetadata?.[AUTO_MEMORY_SNAPSHOT_METADATA] !== true ||
        keep(part),
    );
    if (parts?.length === content.parts?.length) return [content];
    return parts?.length ? [{ ...content, parts }] : [];
  });
}

export function appendAutoMemoryContext(
  contents: Content[],
  catalog: string,
): Content[] {
  if (!catalog || catalog === EMPTY_AUTO_MEMORY_CATALOG) return contents;
  return appendRequestOnlyText(contents, catalog);
}

export function appendRequestOnlyText(
  contents: Content[],
  text: string,
): Content[] {
  const last = contents.at(-1);
  // Stored history never reproduces this text. Mark it
  // as a trailing volatile part so the provider cache passes anchor their
  // per-turn breakpoint *before* it — a breakpoint on a block no later request
  // contains can never be read back (issue #11627's invariant).
  const part: Part = {
    text,
    partMetadata: { [REATTACH_BOUNDARY_METADATA]: true },
  };
  return last?.role === 'user'
    ? [
        ...contents.slice(0, -1),
        { ...last, parts: [...(last.parts ?? []), part] },
      ]
    : [...contents, { role: 'user', parts: [part] }];
}
