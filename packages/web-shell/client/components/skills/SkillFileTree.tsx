/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDownIcon,
  ChevronRightIcon,
  FileCodeIcon,
  FileIcon,
  FileTextIcon,
  FolderIcon,
  FolderOpenIcon,
  Trash2Icon,
} from 'lucide-react';
import type { DaemonSkillFileEntry } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { cn } from '../../lib/utils';

interface SkillTreeNode {
  name: string;
  path: string;
  type: 'dir' | 'file';
  file?: DaemonSkillFileEntry;
  children: SkillTreeNode[];
}

export function buildSkillFileTree(
  files: readonly DaemonSkillFileEntry[],
): SkillTreeNode[] {
  const root: SkillTreeNode[] = [];

  for (const file of files) {
    const parts = file.path.split('/');
    let level = root;
    let currentPath = '';

    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index]!;
      currentPath = currentPath ? `${currentPath}/${part}` : part;
      const isFile = index === parts.length - 1;

      let existing = level.find(
        (node) => node.name === part && node.type === (isFile ? 'file' : 'dir'),
      );
      if (!existing) {
        existing = {
          name: part,
          path: currentPath,
          type: isFile ? 'file' : 'dir',
          file: isFile ? file : undefined,
          children: [],
        };
        level.push(existing);
      }
      if (!isFile) {
        level = existing.children;
      }
    }
  }

  const sortNodes = (nodes: SkillTreeNode[], isRoot: boolean): void => {
    nodes.sort((a, b) => {
      if (isRoot && a.path === 'SKILL.md') return -1;
      if (isRoot && b.path === 'SKILL.md') return 1;
      if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const node of nodes) {
      if (node.children.length > 0) {
        sortNodes(node.children, false);
      }
    }
  };

  sortNodes(root, true);
  return root;
}

function collectDirectoryPaths(nodes: readonly SkillTreeNode[]): string[] {
  const dirs: string[] = [];
  for (const node of nodes) {
    if (node.type === 'dir') {
      dirs.push(node.path);
      dirs.push(...collectDirectoryPaths(node.children));
    }
  }
  return dirs;
}

function collectVisiblePaths(
  nodes: readonly SkillTreeNode[],
  collapsedDirs: ReadonlySet<string>,
  paths: string[] = [],
): string[] {
  for (const node of nodes) {
    paths.push(node.path);
    if (node.type === 'dir' && !collapsedDirs.has(node.path)) {
      collectVisiblePaths(node.children, collapsedDirs, paths);
    }
  }
  return paths;
}

function pickFileIcon(fileName: string) {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.md') || lower.endsWith('.txt')) {
    return FileTextIcon;
  }
  if (
    lower.endsWith('.ts') ||
    lower.endsWith('.tsx') ||
    lower.endsWith('.js') ||
    lower.endsWith('.mjs') ||
    lower.endsWith('.cjs') ||
    lower.endsWith('.py') ||
    lower.endsWith('.sh') ||
    lower.endsWith('.json') ||
    lower.endsWith('.yaml') ||
    lower.endsWith('.yml')
  ) {
    return FileCodeIcon;
  }
  return FileIcon;
}

export interface SkillFileTreeProps {
  files: readonly DaemonSkillFileEntry[];
  selectedPath: string | null;
  dirtyPath?: string | null;
  writable: boolean;
  onSelect: (filePath: string) => void;
  onRequestDelete?: (filePath: string) => void;
}

export function SkillFileTree({
  files,
  selectedPath,
  dirtyPath,
  writable,
  onSelect,
  onRequestDelete,
}: SkillFileTreeProps) {
  const { t } = useI18n();
  const tree = useMemo(() => buildSkillFileTree(files), [files]);
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(
    () => new Set(),
  );
  const [focusedPath, setFocusedPath] = useState<string | null>(null);
  const treeRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const validDirs = new Set(collectDirectoryPaths(tree));
    setCollapsedDirs((prev) => {
      if (prev.size === 0) return prev;
      const next = new Set<string>();
      for (const dir of prev) {
        if (validDirs.has(dir)) next.add(dir);
      }
      return next.size === prev.size ? prev : next;
    });
  }, [tree]);

  useEffect(() => {
    if (!selectedPath || !selectedPath.includes('/')) return;
    const ancestors: string[] = [];
    let cursor = selectedPath;
    while (cursor.includes('/')) {
      cursor = cursor.slice(0, cursor.lastIndexOf('/'));
      ancestors.push(cursor);
    }
    setCollapsedDirs((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set(prev);
      for (const dir of ancestors) {
        if (next.delete(dir)) changed = true;
      }
      return changed ? next : prev;
    });
  }, [selectedPath]);

  const visiblePaths = useMemo(
    () => collectVisiblePaths(tree, collapsedDirs),
    [tree, collapsedDirs],
  );
  const previousVisiblePathsRef = useRef<string[]>(visiblePaths);
  useEffect(() => {
    const previousPaths = previousVisiblePathsRef.current;
    previousVisiblePathsRef.current = visiblePaths;
    if (
      !focusedPath ||
      !previousPaths.includes(focusedPath) ||
      visiblePaths.includes(focusedPath)
    ) {
      return;
    }
    const fallbackPath =
      selectedPath && visiblePaths.includes(selectedPath)
        ? selectedPath
        : visiblePaths.includes('SKILL.md')
          ? 'SKILL.md'
          : visiblePaths[0];
    if (!fallbackPath) return;
    const target = Array.from(
      treeRef.current?.querySelectorAll<HTMLElement>(
        '[data-skill-tree-path]',
      ) ?? [],
    ).find((element) => element.dataset.skillTreePath === fallbackPath);
    target?.focus();
    setFocusedPath(fallbackPath);
  }, [focusedPath, selectedPath, visiblePaths]);
  const tabbablePath =
    focusedPath && visiblePaths.includes(focusedPath)
      ? focusedPath
      : selectedPath && visiblePaths.includes(selectedPath)
        ? selectedPath
        : (visiblePaths[0] ?? null);

  function handleTreeKeyDown(event: React.KeyboardEvent<HTMLDivElement>): void {
    const target = (event.target as HTMLElement | null)?.closest<HTMLElement>(
      '[role="treeitem"]',
    );
    if (!target) return;
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>('[role="treeitem"]'),
    );
    const index = items.indexOf(target);
    if (index < 0) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      items[Math.min(index + 1, items.length - 1)]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      items[Math.max(index - 1, 0)]?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      items[items.length - 1]?.focus();
    } else if (event.key === 'ArrowRight') {
      if (target.getAttribute('aria-expanded') === 'false') {
        event.preventDefault();
        target.click();
      }
    } else if (event.key === 'ArrowLeft') {
      if (target.getAttribute('aria-expanded') === 'true') {
        event.preventDefault();
        target.click();
      }
    } else if (event.key === 'Delete' || event.key === 'Backspace') {
      const path = target.getAttribute('data-skill-file-path');
      if (path && path !== 'SKILL.md' && writable && onRequestDelete) {
        event.preventDefault();
        onRequestDelete(path);
      }
    }
  }

  function toggleDir(dirPath: string): void {
    setCollapsedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      return next;
    });
  }

  function renderNode(node: SkillTreeNode, depth: number) {
    const paddingLeft = 8 + depth * 14;

    if (node.type === 'dir') {
      const collapsed = collapsedDirs.has(node.path);
      return (
        <div key={`dir:${node.path}`} role="none">
          <button
            type="button"
            role="treeitem"
            aria-level={depth + 1}
            aria-expanded={!collapsed}
            data-skill-tree-path={node.path}
            tabIndex={tabbablePath === node.path ? 0 : -1}
            className="flex w-full items-center gap-1.5 rounded-md py-1.5 pr-2 text-left text-xs text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
            style={{ paddingLeft }}
            onFocus={() => setFocusedPath(node.path)}
            onClick={() => toggleDir(node.path)}
          >
            {collapsed ? (
              <ChevronRightIcon className="size-3.5 shrink-0" />
            ) : (
              <ChevronDownIcon className="size-3.5 shrink-0" />
            )}
            {collapsed ? (
              <FolderIcon className="size-3.5 shrink-0" />
            ) : (
              <FolderOpenIcon className="size-3.5 shrink-0" />
            )}
            <span className="min-w-0 flex-1 truncate">{node.name}</span>
          </button>
          {!collapsed ? (
            <div role="group">
              {node.children.map((child) => renderNode(child, depth + 1))}
            </div>
          ) : null}
        </div>
      );
    }

    const Icon = pickFileIcon(node.name);
    const isSelected = selectedPath === node.path;
    const isDirty = dirtyPath === node.path;
    const canDelete =
      writable && node.path !== 'SKILL.md' && Boolean(onRequestDelete);

    return (
      <div
        key={`file:${node.path}`}
        role="none"
        className={cn(
          'group flex items-center gap-1 rounded-md pr-1 transition-colors',
          isSelected
            ? 'bg-accent text-accent-foreground'
            : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground',
        )}
      >
        <button
          type="button"
          role="treeitem"
          aria-level={depth + 1}
          aria-selected={isSelected}
          tabIndex={tabbablePath === node.path ? 0 : -1}
          className="flex min-w-0 flex-1 items-center gap-1.5 py-1.5 text-left text-xs focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
          style={{ paddingLeft: paddingLeft + 14 }}
          aria-current={isSelected ? 'true' : undefined}
          data-skill-file-path={node.path}
          data-skill-tree-path={node.path}
          onFocus={() => setFocusedPath(node.path)}
          onClick={() => onSelect(node.path)}
        >
          <Icon className="size-3.5 shrink-0" />
          <span
            className={cn(
              'min-w-0 flex-1 truncate',
              isSelected || node.path === 'SKILL.md' ? 'font-medium' : '',
            )}
          >
            {node.name}
          </span>
          {isDirty ? (
            <span
              className="size-1.5 shrink-0 rounded-full bg-primary"
              aria-label={t('skills.files.modified')}
            />
          ) : null}
        </button>
        {canDelete ? (
          <button
            type="button"
            tabIndex={-1}
            aria-label={`${t('skills.files.deleteFile')}: ${node.path}`}
            title={t('skills.files.deleteFile')}
            className="flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground opacity-0 transition-opacity hover:bg-destructive/10 hover:text-destructive focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none group-hover:opacity-100 [@media(hover:none),(pointer:coarse)]:opacity-100 max-md:size-9"
            onFocus={() => setFocusedPath(node.path)}
            onClick={(event) => {
              event.stopPropagation();
              onRequestDelete?.(node.path);
            }}
          >
            <Trash2Icon className="size-3.5" />
          </button>
        ) : null}
      </div>
    );
  }

  return (
    <div
      ref={treeRef}
      className="flex flex-col gap-0.5"
      role="tree"
      aria-label={t('skills.files.title')}
      onKeyDown={handleTreeKeyDown}
    >
      {tree.map((node) => renderNode(node, 0))}
    </div>
  );
}
