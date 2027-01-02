/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { TurnOutputFileChange } from './TurnOutputs';
import { displayPath } from './TurnOutputs';

export interface FileTreeNode {
  name: string;
  path: string;
  file?: TurnOutputFileChange;
  children: FileTreeNode[];
}

export function buildFileTree(
  changes: readonly TurnOutputFileChange[],
  workspaceCwd?: string,
): FileTreeNode {
  const root: FileTreeNode = { name: '', path: '', children: [] };
  for (const change of changes) {
    const parts = displayPath(change.path, workspaceCwd)
      .split('/')
      .filter(Boolean);
    let current = root;
    for (let index = 0; index < parts.length; index++) {
      const part = parts[index]!;
      const path = parts.slice(0, index + 1).join('/');
      let child = current.children.find((node) => node.name === part);
      if (!child) {
        child = { name: part, path, children: [] };
        current.children.push(child);
      }
      if (index === parts.length - 1) child.file = change;
      current = child;
    }
  }
  sortTree(root);
  return root;
}

function sortTree(node: FileTreeNode) {
  node.children.sort((left, right) => {
    if (Boolean(left.file) !== Boolean(right.file)) return left.file ? 1 : -1;
    return left.name.localeCompare(right.name);
  });
  for (const child of node.children) sortTree(child);
}
