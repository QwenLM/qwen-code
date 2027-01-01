/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  ChevronDownIcon,
  ChevronRightIcon,
  ClipboardIcon,
  FileIcon,
  FolderIcon,
  FolderOpenIcon,
  QuoteIcon,
  RotateCcwIcon,
} from 'lucide-react';
import { Button } from './ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from './ui/dialog';
import { Input } from './ui/input';

const ROOT_PATH = '.';

type DirectoryStatus = 'loading' | 'loaded' | 'error';

export interface LocalFilesBrowserEntry {
  name: string;
  path: string;
  kind: 'file' | 'directory';
  size?: number;
  lastModified?: number | string;
}

export interface LocalFilesBrowserDirectoryResult {
  entries: Array<LocalFilesBrowserEntry>;
  truncated: boolean;
}

export interface LocalFilesBrowserFileResult {
  content: string;
  totalLines: number;
  truncated: boolean;
}

export interface LocalFilesBrowserProps {
  rootName: string;
  listDirectory: (path: string) => Promise<LocalFilesBrowserDirectoryResult>;
  readFile: (path: string) => Promise<LocalFilesBrowserFileResult>;
  onReferenceFile?: (path: string) => void;
  onCopyPath: (path: string) => void;
  onClose?: () => void;
  title?: string;
  description?: string;
  formatLines?: (count: number) => string;
  labels?: Partial<{
    search: string;
    close: string;
    copyPath: string;
    reference: string;
    selectFile: string;
    loading: string;
    empty: string;
    noMatches: string;
    retry: string;
    emptyDirectory: string;
    truncated: string;
    previewLoading: string;
    previewTruncated: string;
    emptyFile: string;
    expand: string;
    collapse: string;
  }>;
}

interface DirectoryState {
  status: DirectoryStatus;
  entries: Array<LocalFilesBrowserEntry>;
  truncated: boolean;
  error?: string;
}

interface PreviewState {
  path: string;
  status: 'loading' | 'loaded' | 'error';
  result?: LocalFilesBrowserFileResult;
  error?: string;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function matchesEntry(
  path: string,
  query: string,
  directories: Map<string, DirectoryState>,
  visited: Set<string>,
): boolean {
  if (visited.has(path)) return false;
  visited.add(path);
  const directory = directories.get(path);
  if (!directory || directory.status !== 'loaded') return false;
  return directory.entries.some(
    (entry) =>
      entry.name.toLocaleLowerCase().includes(query) ||
      (entry.kind === 'directory' &&
        matchesEntry(entry.path, query, directories, visited)),
  );
}

function formatSize(size: number | undefined): string | undefined {
  if (size === undefined) return undefined;
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${Math.round(size / 102.4) / 10} KB`;
  return `${Math.round(size / (1024 * 102.4)) / 10} MB`;
}

function EntryIcon({
  entry,
  expanded,
}: {
  entry: LocalFilesBrowserEntry;
  expanded: boolean;
}) {
  if (entry.kind === 'directory') {
    return expanded ? (
      <FolderOpenIcon aria-hidden />
    ) : (
      <FolderIcon aria-hidden />
    );
  }
  return <FileIcon aria-hidden />;
}

export function LocalFilesBrowser({
  rootName,
  listDirectory,
  readFile,
  onReferenceFile,
  onCopyPath,
  onClose,
  title = 'Local files',
  description,
  formatLines = (count) => `${count} ${count === 1 ? 'line' : 'lines'}`,
  labels = {},
}: LocalFilesBrowserProps) {
  const text = {
    search: 'Search files',
    close: 'Close file browser',
    copyPath: 'Copy path',
    reference: 'Reference',
    selectFile: 'Select a file to preview its contents.',
    loading: 'Loading…',
    empty: 'No files found.',
    noMatches: 'No matching files.',
    retry: 'Retry',
    emptyDirectory: 'Empty directory',
    truncated: 'Some entries are hidden because this directory is truncated.',
    previewLoading: 'Loading file…',
    previewTruncated: 'Preview truncated; the file has more content.',
    emptyFile: '(empty file)',
    expand: 'Expand',
    collapse: 'Collapse',
    ...labels,
  };
  const [directories, setDirectories] = useState<Map<string, DirectoryState>>(
    () =>
      new Map([
        [ROOT_PATH, { status: 'loading', entries: [], truncated: false }],
      ]),
  );
  const [expanded, setExpanded] = useState<Set<string>>(
    () => new Set([ROOT_PATH]),
  );
  const [query, setQuery] = useState('');
  const [preview, setPreview] = useState<PreviewState>();
  const requestIds = useRef(new Map<string, number>());
  const nextRequestId = useRef(0);
  const previewRequestId = useRef(0);

  const loadDirectory = useCallback(
    async (path: string) => {
      const requestId = nextRequestId.current + 1;
      nextRequestId.current = requestId;
      requestIds.current.set(path, requestId);
      setDirectories((current) => {
        const previous = current.get(path);
        return new Map(current).set(path, {
          status: 'loading',
          entries: previous?.entries ?? [],
          truncated: previous?.truncated ?? false,
        });
      });
      try {
        const result = await listDirectory(path);
        if (requestIds.current.get(path) !== requestId) return;
        setDirectories((current) =>
          new Map(current).set(path, {
            status: 'loaded',
            entries: result.entries,
            truncated: result.truncated,
          }),
        );
      } catch (error) {
        if (requestIds.current.get(path) !== requestId) return;
        setDirectories((current) =>
          new Map(current).set(path, {
            status: 'error',
            entries: [],
            truncated: false,
            error: errorMessage(error, 'Unable to load this directory.'),
          }),
        );
      }
    },
    [listDirectory],
  );

  useEffect(() => {
    const ids = requestIds.current;
    ids.clear();
    previewRequestId.current += 1;
    setDirectories(
      new Map([
        [ROOT_PATH, { status: 'loading', entries: [], truncated: false }],
      ]),
    );
    setExpanded(new Set([ROOT_PATH]));
    setQuery('');
    setPreview(undefined);
    void loadDirectory(ROOT_PATH);
    return () => {
      ids.clear();
      previewRequestId.current += 1;
    };
  }, [loadDirectory, rootName]);

  const openFile = useCallback(
    async (path: string) => {
      const requestId = previewRequestId.current + 1;
      previewRequestId.current = requestId;
      setPreview({ path, status: 'loading' });
      try {
        const result = await readFile(path);
        if (previewRequestId.current !== requestId) return;
        setPreview({ path, status: 'loaded', result });
      } catch (error) {
        if (previewRequestId.current !== requestId) return;
        setPreview({
          path,
          status: 'error',
          error: errorMessage(error, 'Unable to read this file.'),
        });
      }
    },
    [readFile],
  );

  const toggleDirectory = useCallback(
    (path: string) => {
      const shouldExpand = !expanded.has(path);
      setExpanded((current) => {
        const next = new Set(current);
        if (next.has(path)) {
          next.delete(path);
        } else {
          next.add(path);
        }
        return next;
      });
      if (shouldExpand) {
        const directory = directories.get(path);
        if (!directory || directory.status === 'error') {
          void loadDirectory(path);
        }
      }
    },
    [directories, expanded, loadDirectory],
  );

  const normalizedQuery = query.trim().toLocaleLowerCase();
  const root = directories.get(ROOT_PATH);

  const renderDirectory = (
    path: string,
    depth: number,
    forceExpanded = false,
    visited = new Set<string>(),
  ): ReactNode => {
    if (visited.has(path)) return null;
    visited.add(path);
    const directory = directories.get(path);
    if (!directory || directory.status !== 'loaded') return null;
    const entries = normalizedQuery
      ? directory.entries.filter(
          (entry) =>
            entry.name.toLocaleLowerCase().includes(normalizedQuery) ||
            (entry.kind === 'directory' &&
              matchesEntry(
                entry.path,
                normalizedQuery,
                directories,
                new Set(visited),
              )),
        )
      : directory.entries;

    return entries.map((entry) => {
      const isExpanded =
        entry.kind === 'directory' &&
        (forceExpanded || expanded.has(entry.path));
      const childDirectory = directories.get(entry.path);
      const size = formatSize(entry.size);
      return (
        <div key={entry.path}>
          <div
            className="flex min-w-0 items-center gap-1 rounded-md px-1 py-0.5 hover:bg-muted"
            style={{ paddingInlineStart: `${depth * 1.25 + 0.25}rem` }}
          >
            {entry.kind === 'directory' ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={`${isExpanded ? text.collapse : text.expand} ${entry.name}`}
                aria-expanded={isExpanded}
                onClick={() => toggleDirectory(entry.path)}
              >
                {isExpanded ? (
                  <ChevronDownIcon aria-hidden />
                ) : (
                  <ChevronRightIcon aria-hidden />
                )}
              </Button>
            ) : (
              <span className="size-6 shrink-0" aria-hidden />
            )}
            <Button
              type="button"
              variant="ghost"
              className="h-7 min-w-0 flex-1 justify-start gap-2 overflow-hidden px-1 text-start"
              aria-current={preview?.path === entry.path ? 'true' : undefined}
              onClick={() =>
                entry.kind === 'directory'
                  ? toggleDirectory(entry.path)
                  : void openFile(entry.path)
              }
            >
              <EntryIcon entry={entry} expanded={isExpanded} />
              <span className="truncate">{entry.name}</span>
              {entry.kind === 'file' && size ? (
                <span className="ms-auto shrink-0 text-xs text-muted-foreground">
                  {size}
                </span>
              ) : null}
            </Button>
          </div>
          {entry.kind === 'directory' && isExpanded ? (
            <>
              {childDirectory?.status === 'loading' ? (
                <p
                  className="py-1 text-xs text-muted-foreground"
                  style={{ paddingInlineStart: `${(depth + 1) * 1.25 + 2}rem` }}
                >
                  {text.loading}
                </p>
              ) : null}
              {childDirectory?.status === 'error' ? (
                <div
                  className="flex items-center gap-2 py-1 text-xs"
                  style={{ paddingInlineStart: `${(depth + 1) * 1.25 + 2}rem` }}
                >
                  <span className="text-destructive" role="alert">
                    {childDirectory.error}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={`${text.retry} ${entry.name}`}
                    onClick={() => void loadDirectory(entry.path)}
                  >
                    <RotateCcwIcon aria-hidden />
                  </Button>
                </div>
              ) : null}
              {childDirectory?.status === 'loaded' &&
              childDirectory.entries.length === 0 ? (
                <p
                  className="py-1 text-xs text-muted-foreground"
                  style={{ paddingInlineStart: `${(depth + 1) * 1.25 + 2}rem` }}
                >
                  {text.emptyDirectory}
                </p>
              ) : null}
              {childDirectory?.status === 'loaded' &&
              childDirectory.truncated ? (
                <p
                  className="py-1 text-xs text-muted-foreground"
                  style={{ paddingInlineStart: `${(depth + 1) * 1.25 + 2}rem` }}
                >
                  {text.truncated}
                </p>
              ) : null}
              {renderDirectory(
                entry.path,
                depth + 1,
                Boolean(normalizedQuery) || forceExpanded,
                new Set(visited),
              )}
            </>
          ) : null}
        </div>
      );
    });
  };

  const rootEntries = normalizedQuery
    ? (root?.entries ?? []).filter(
        (entry) =>
          entry.name.toLocaleLowerCase().includes(normalizedQuery) ||
          (entry.kind === 'directory' &&
            matchesEntry(
              entry.path,
              normalizedQuery,
              directories,
              new Set([ROOT_PATH]),
            )),
      )
    : (root?.entries ?? []);
  const rootIsExpanded = expanded.has(ROOT_PATH);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose?.();
      }}
    >
      <DialogContent
        className="flex h-[min(calc(100dvh_-_var(--web-shell-visual-viewport-inset-bottom,0px)_-_2rem),46rem)] w-[min(calc(100vw-2rem),56rem)] max-w-[min(calc(100vw-2rem),56rem)] flex-col gap-3 overflow-hidden p-3 sm:max-w-4xl sm:p-4"
        closeLabel={text.close}
      >
        <DialogHeader className="shrink-0 gap-1 pe-8">
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription className="truncate">
            {description ??
              `Browse files in ${rootName || 'the connected directory'}.`}
          </DialogDescription>
        </DialogHeader>
        <div className="flex min-h-0 flex-1 flex-col gap-3 md:flex-row">
          <section className="flex min-h-0 min-w-0 flex-1 flex-col gap-2 md:w-72 md:flex-none">
            <label htmlFor="local-files-browser-search" className="sr-only">
              {text.search}
            </label>
            <Input
              id="local-files-browser-search"
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={text.search}
              aria-label={text.search}
            />
            <div className="min-h-0 flex-1 overflow-y-auto rounded-md border p-1.5">
              <div className="min-w-0 py-0.5">
                <div className="flex items-center gap-1 rounded-md px-1 py-0.5 hover:bg-muted">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={`${rootIsExpanded ? text.collapse : text.expand} ${rootName}`}
                    aria-expanded={rootIsExpanded}
                    onClick={() => toggleDirectory(ROOT_PATH)}
                  >
                    {rootIsExpanded ? (
                      <ChevronDownIcon aria-hidden />
                    ) : (
                      <ChevronRightIcon aria-hidden />
                    )}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    className="h-7 min-w-0 flex-1 justify-start gap-2 px-1 text-start"
                    onClick={() => toggleDirectory(ROOT_PATH)}
                  >
                    {rootIsExpanded ? (
                      <FolderOpenIcon aria-hidden />
                    ) : (
                      <FolderIcon aria-hidden />
                    )}
                    <span className="truncate font-medium">{rootName}</span>
                  </Button>
                </div>
                {rootIsExpanded && root?.status === 'loading' ? (
                  <p className="px-10 py-2 text-xs text-muted-foreground">
                    {text.loading}
                  </p>
                ) : null}
                {root?.status === 'error' ? (
                  <div className="flex items-center gap-2 px-10 py-2 text-xs">
                    <span className="text-destructive" role="alert">
                      {root.error}
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={`${text.retry} ${rootName}`}
                      onClick={() => void loadDirectory(ROOT_PATH)}
                    >
                      <RotateCcwIcon aria-hidden />
                    </Button>
                  </div>
                ) : null}
                {rootIsExpanded && root?.status === 'loaded' ? (
                  <>
                    {rootEntries.length === 0 ? (
                      <p className="px-10 py-2 text-xs text-muted-foreground">
                        {normalizedQuery ? text.noMatches : text.empty}
                      </p>
                    ) : (
                      renderDirectory(ROOT_PATH, 1, Boolean(normalizedQuery))
                    )}
                    {root.truncated ? (
                      <p className="px-10 py-2 text-xs text-muted-foreground">
                        {text.truncated}
                      </p>
                    ) : null}
                  </>
                ) : null}
              </div>
            </div>
          </section>

          <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-md border">
            {preview ? (
              <>
                <div className="flex min-w-0 shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2">
                  <FileIcon aria-hidden className="size-4 shrink-0" />
                  <span className="min-w-0 flex-1 truncate font-mono text-xs">
                    {preview.path}
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => onCopyPath(preview.path)}
                  >
                    <ClipboardIcon aria-hidden />
                    <span className="hidden sm:inline">{text.copyPath}</span>
                    <span className="sr-only sm:hidden">{text.copyPath}</span>
                  </Button>
                  {onReferenceFile ? (
                    <Button
                      type="button"
                      size="sm"
                      disabled={preview.status === 'error'}
                      onClick={() => onReferenceFile(preview.path)}
                    >
                      <QuoteIcon aria-hidden />
                      {text.reference}
                    </Button>
                  ) : null}
                </div>
                <div className="min-h-0 flex-1 overflow-auto">
                  <div className="p-3">
                    {preview.status === 'loading' ? (
                      <p className="text-sm text-muted-foreground">
                        {text.previewLoading}
                      </p>
                    ) : null}
                    {preview.status === 'error' ? (
                      <div className="flex flex-col items-start gap-2">
                        <p className="text-sm text-destructive" role="alert">
                          {preview.error}
                        </p>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => void openFile(preview.path)}
                        >
                          {text.retry}
                        </Button>
                      </div>
                    ) : null}
                    {preview.status === 'loaded' && preview.result ? (
                      <>
                        <div className="mb-2 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                          <span>{formatLines(preview.result.totalLines)}</span>
                          {preview.result.truncated ? (
                            <span>{text.previewTruncated}</span>
                          ) : null}
                        </div>
                        <pre className="overflow-x-auto whitespace-pre-wrap break-words font-mono text-xs leading-relaxed">
                          {preview.result.content || text.emptyFile}
                        </pre>
                      </>
                    ) : null}
                  </div>
                </div>
              </>
            ) : (
              <div className="flex min-h-40 flex-1 items-center justify-center p-4 text-center text-sm text-muted-foreground">
                {text.selectFile}
              </div>
            )}
          </section>
        </div>
      </DialogContent>
    </Dialog>
  );
}
