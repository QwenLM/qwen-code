/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useState } from 'react';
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
        <div key={`dir:${node.path}`}>
          <button
            type="button"
            className="flex w-full items-center gap-1.5 rounded-md py-1.5 pr-2 text-left text-xs text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
            style={{ paddingLeft }}
            aria-expanded={!collapsed}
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
            <div>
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
        className={cn(
          'group flex items-center gap-1 rounded-md pr-1 transition-colors',
          isSelected
            ? 'bg-accent text-accent-foreground'
            : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground',
        )}
      >
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-1.5 py-1.5 text-left text-xs focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
          style={{ paddingLeft: paddingLeft + 14 }}
          aria-current={isSelected ? 'true' : undefined}
          data-skill-file-path={node.path}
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
            aria-label={`${t('skills.files.deleteFile')}: ${node.path}`}
            title={t('skills.files.deleteFile')}
            className="flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground opacity-0 transition-opacity hover:bg-destructive/10 hover:text-destructive focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none group-hover:opacity-100"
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
      className="flex flex-col gap-0.5"
      role="tree"
      aria-label={t('skills.files.title')}
    >
      {tree.map((node) => renderNode(node, 0))}
    </div>
  );
}
