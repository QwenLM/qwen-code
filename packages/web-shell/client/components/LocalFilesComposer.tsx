/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createContext,
  useCallback,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import type {
  LocalListResult,
  LocalReadResult,
} from '../local-files/local-directory';
import type {
  WebShellAtItem,
  WebShellAtProvider,
  WebShellComposerTag,
} from '../customization';
import {
  escapeAtReferenceText,
  sanitizeInsertText,
} from '../hooks/useAtMentionSources';

export interface LocalFilesBridgeApi {
  rootName: string;
  listDirectory: (path: string) => Promise<LocalListResult>;
  readFile: (path: string) => Promise<LocalReadResult>;
}

export interface LocalFileReference {
  path: string;
  rootName: string;
}

export interface LocalFilesComposerContext {
  slot: HTMLDivElement;
  insert: (text: string) => void;
  referenceLocalFile: (file: LocalFileReference) => void;
  registerLocalFilesApi: (api: LocalFilesBridgeApi | null) => void;
}

export const LocalFilesComposer =
  createContext<LocalFilesComposerContext | null>(null);

const MAX_AT_SEARCH_DIRS = 30;
const MAX_AT_SEARCH_RESULTS = 25;
const SKIPPED_SUBDIRS = new Set(['.git', 'node_modules']);

export function claimsLocalFilesTypedQuery(query: string): boolean {
  return (
    query.startsWith('local/') ||
    query.startsWith('local-files/') ||
    (query.startsWith('local-') && 'local-files/'.startsWith(query))
  );
}

export function createLocalFileComposerTag(
  rootName: string,
  path: string,
  deviceLabel: string,
): WebShellComposerTag {
  const display = `${rootName}/${path} · ${deviceLabel}`;
  const serialized = `@local-files/${escapeAtReferenceText(sanitizeInsertText(path))}`;
  return {
    id: `local-file:${rootName}:${path}`,
    kind: 'file',
    label: display,
    value: display,
    serialized,
    metadata: {
      fileKind: 'file',
      filePath: path,
      localFile: {
        source: 'local-device',
        rootName,
        path,
      },
    },
  };
}

export async function searchLocalFilesForAtMention(
  api: LocalFilesBridgeApi,
  query: string,
  signal: AbortSignal,
  deviceLabel: string,
): Promise<WebShellAtItem[]> {
  const stripped = query.startsWith('local-files/')
    ? query.slice('local-files/'.length)
    : query.startsWith('local/')
      ? query.slice('local/'.length)
      : query;
  const trimmed = stripped.replace(/^\/+/, '');
  const slash = trimmed.lastIndexOf('/');
  const startDir = slash >= 0 ? trimmed.slice(0, slash) : '';
  const needle = (slash >= 0 ? trimmed.slice(slash + 1) : trimmed)
    .trim()
    .toLowerCase();

  const queue: string[] = [startDir];
  const visited = new Set<string>();
  const items: WebShellAtItem[] = [];

  while (
    queue.length > 0 &&
    visited.size < MAX_AT_SEARCH_DIRS &&
    items.length < MAX_AT_SEARCH_RESULTS
  ) {
    if (signal.aborted) return [];
    const dir = queue.shift()!;
    if (visited.has(dir)) continue;
    visited.add(dir);

    let result: LocalListResult;
    try {
      result = await api.listDirectory(dir);
    } catch {
      continue;
    }
    if (signal.aborted) return [];

    for (const entry of result.entries) {
      if (items.length >= MAX_AT_SEARCH_RESULTS) break;
      if (entry.kind === 'directory') {
        if (!SKIPPED_SUBDIRS.has(entry.name)) {
          queue.push(entry.path);
        }
        continue;
      }
      const relative = startDir
        ? entry.path.slice(startDir.length + 1)
        : entry.path;
      const matchTarget = relative.toLowerCase();
      if (needle && !matchTarget.includes(needle)) continue;
      const tag = createLocalFileComposerTag(
        api.rootName,
        entry.path,
        deviceLabel,
      );
      items.push({
        id: tag.id,
        label: entry.name,
        description: `${api.rootName}/${entry.path} · ${deviceLabel}`,
        insertText: `${tag.serialized} `,
        composerTag: tag,
      });
    }
  }

  return items;
}

export interface LocalFilesComposerEditorHandle {
  insertText: (text: string) => void;
  addTags: (
    tags: readonly WebShellComposerTag[],
    options?: { placement?: 'top' | 'inline' },
  ) => void;
  focus: () => void;
}

export function useLocalFilesComposer({
  enabled,
  editorRef,
  closeMobileDrawer,
  revealComposer,
  titleLabel,
  descriptionLabel,
  deviceLabel,
  baseProviders,
}: {
  enabled: boolean;
  editorRef: RefObject<LocalFilesComposerEditorHandle | null>;
  closeMobileDrawer: () => void;
  revealComposer: () => void;
  titleLabel: string;
  descriptionLabel: string;
  deviceLabel: string;
  baseProviders?: readonly WebShellAtProvider[];
}) {
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  const [api, setApi] = useState<LocalFilesBridgeApi | null>(null);
  const revealRef = useRef(revealComposer);
  revealRef.current = revealComposer;

  const insert = useCallback(
    (text: string) => {
      closeMobileDrawer();
      revealRef.current();
      editorRef.current?.insertText(text);
      requestAnimationFrame(() => editorRef.current?.focus());
    },
    [closeMobileDrawer, editorRef],
  );

  const referenceLocalFile = useCallback(
    (file: LocalFileReference) => {
      closeMobileDrawer();
      revealRef.current();
      const tag = createLocalFileComposerTag(
        file.rootName,
        file.path,
        deviceLabel,
      );
      editorRef.current?.addTags([tag], { placement: 'top' });
      requestAnimationFrame(() => editorRef.current?.focus());
    },
    [closeMobileDrawer, deviceLabel, editorRef],
  );

  const localProvider = useMemo<WebShellAtProvider | undefined>(() => {
    if (!api) return undefined;
    return {
      id: 'local-files',
      label: titleLabel,
      description: descriptionLabel,
      order: 0,
      claimsTypedQuery: claimsLocalFilesTypedQuery,
      search: ({ query, signal }) =>
        searchLocalFilesForAtMention(api, query, signal, deviceLabel),
    };
  }, [api, descriptionLabel, deviceLabel, titleLabel]);

  const atProviders = useMemo(
    () =>
      localProvider ? [localProvider, ...(baseProviders ?? [])] : baseProviders,
    [baseProviders, localProvider],
  );

  const contextValue = useMemo<LocalFilesComposerContext | null>(
    () =>
      enabled && slot
        ? {
            slot,
            insert,
            referenceLocalFile,
            registerLocalFilesApi: setApi,
          }
        : null,
    [enabled, insert, referenceLocalFile, slot],
  );

  return { setSlot, atProviders, contextValue };
}
