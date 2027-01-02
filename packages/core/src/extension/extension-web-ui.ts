/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  isUnverifiableIdentityError,
  openSyncNoFollow,
} from '../utils/no-follow-open.js';
import { isPathWithin } from './agent-plugins-v1/paths.js';

export type ExtensionWebUiPanelSurface = 'right-panel' | 'extension-detail';

export interface ExtensionWebUiPanelConfig {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly surface: ExtensionWebUiPanelSurface;
  readonly entry: string;
}

export interface ExtensionWebUiConfig {
  readonly detailMarkdown?: string;
  readonly panels?: readonly ExtensionWebUiPanelConfig[];
}

export const MAX_EXTENSION_WEB_UI_PANELS = 16;
export const MAX_EXTENSION_WEB_UI_HTML_BYTES = 512 * 1024;
export const MAX_EXTENSION_WEB_UI_MARKDOWN_BYTES = 128 * 1024;

const PANEL_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ALLOWED_SURFACES = new Set<ExtensionWebUiPanelSurface>([
  'right-panel',
  'extension-detail',
]);

export function isValidExtensionWebUiPanelId(id: string): boolean {
  return PANEL_ID_PATTERN.test(id);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStrictDescendant(rootPath: string, candidatePath: string): boolean {
  const rel = path.relative(rootPath, candidatePath);
  return rel !== '' && isPathWithin(rootPath, candidatePath);
}

function tryLstatSync(targetPath: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(targetPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return undefined;
    }
    throw error;
  }
}

function assertSafeRelativePath(
  rawPath: unknown,
  fieldLabel: string,
  allowedExtensions: readonly string[],
): string {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    throw new Error(`Invalid webUi ${fieldLabel}: expected a non-empty string`);
  }
  if (rawPath.includes('\0')) {
    throw new Error(`Invalid webUi ${fieldLabel}: NUL byte is not allowed`);
  }
  const normalized = rawPath.replace(/\\/g, '/').trim();
  if (
    path.isAbsolute(rawPath) ||
    normalized.startsWith('/') ||
    /^[A-Za-z]:/.test(normalized)
  ) {
    throw new Error(
      `Invalid webUi ${fieldLabel}: "${rawPath}" must be a relative path inside the extension directory`,
    );
  }
  const segments = normalized.split('/');
  if (segments.some((segment) => segment === '..')) {
    throw new Error(
      `Invalid webUi ${fieldLabel}: "${rawPath}" must not traverse outside the extension directory`,
    );
  }
  const lower = normalized.toLowerCase();
  if (!allowedExtensions.some((ext) => lower.endsWith(ext))) {
    throw new Error(
      `Invalid webUi ${fieldLabel}: "${rawPath}" must end with ${allowedExtensions.join(' or ')}`,
    );
  }
  return normalized;
}

/**
 * Resolves a validated relative asset path inside `extensionDir` and enforces
 * via `realpathSync` that neither path segments nor symlinks escape the
 * extension root.
 */
export function resolveExtensionWebUiFilePath(
  extensionDir: string,
  relativePath: string,
  fieldLabel: string,
  allowedExtensions: readonly string[],
): string {
  const safeRelative = assertSafeRelativePath(
    relativePath,
    fieldLabel,
    allowedExtensions,
  );
  const resolvedRoot = path.resolve(extensionDir);
  const resolvedTarget = path.resolve(resolvedRoot, safeRelative);
  if (!isStrictDescendant(resolvedRoot, resolvedTarget)) {
    throw new Error(
      `Invalid webUi ${fieldLabel}: "${relativePath}" escapes the extension directory`,
    );
  }

  const realRoot = fs.existsSync(resolvedRoot)
    ? fs.realpathSync.native(resolvedRoot)
    : resolvedRoot;
  const targetLstat = tryLstatSync(resolvedTarget);
  if (targetLstat) {
    let realTarget: string;
    try {
      realTarget = fs.realpathSync.native(resolvedTarget);
    } catch {
      throw new Error(
        `Invalid webUi ${fieldLabel}: "${relativePath}" symlink escapes the extension directory`,
      );
    }
    if (!isStrictDescendant(realRoot, realTarget)) {
      throw new Error(
        `Invalid webUi ${fieldLabel}: "${relativePath}" symlink escapes the extension directory`,
      );
    }
    return realTarget;
  }

  let ancestor = path.dirname(resolvedTarget);
  while (isStrictDescendant(resolvedRoot, ancestor)) {
    if (tryLstatSync(ancestor)) {
      let realAncestor: string;
      try {
        realAncestor = fs.realpathSync.native(ancestor);
      } catch {
        throw new Error(
          `Invalid webUi ${fieldLabel}: "${relativePath}" parent symlink escapes the extension directory`,
        );
      }
      if (!isPathWithin(realRoot, realAncestor)) {
        throw new Error(
          `Invalid webUi ${fieldLabel}: "${relativePath}" parent symlink escapes the extension directory`,
        );
      }
      break;
    }
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  return resolvedTarget;
}

export function validateExtensionWebUiConfig(
  webUi: unknown,
  extensionDir: string,
): void {
  if (webUi === undefined) return;
  if (!isPlainRecord(webUi)) {
    throw new Error('Invalid "webUi" configuration: expected an object');
  }

  if (webUi['detailMarkdown'] !== undefined) {
    resolveExtensionWebUiFilePath(
      extensionDir,
      webUi['detailMarkdown'] as string,
      'detailMarkdown',
      ['.md'],
    );
  }

  if (webUi['panels'] === undefined) return;
  if (!Array.isArray(webUi['panels'])) {
    throw new Error('Invalid "webUi.panels" configuration: expected an array');
  }
  if (webUi['panels'].length > MAX_EXTENSION_WEB_UI_PANELS) {
    throw new Error(
      `Invalid "webUi.panels": exceeds maximum of ${MAX_EXTENSION_WEB_UI_PANELS} panels`,
    );
  }

  const seenIds = new Set<string>();
  for (let i = 0; i < webUi['panels'].length; i += 1) {
    const panel = webUi['panels'][i];
    if (!isPlainRecord(panel)) {
      throw new Error(`Invalid "webUi.panels[${i}]": expected an object`);
    }
    const id = panel['id'];
    if (typeof id !== 'string' || !PANEL_ID_PATTERN.test(id)) {
      throw new Error(
        `Invalid "webUi.panels[${i}].id": expected lowercase slug matching ${PANEL_ID_PATTERN.source}`,
      );
    }
    if (seenIds.has(id)) {
      throw new Error(`Duplicate webUi panel id "${id}"`);
    }
    seenIds.add(id);

    const title = panel['title'];
    if (typeof title !== 'string' || title.trim().length === 0) {
      throw new Error(
        `Invalid "webUi.panels[${i}].title": expected a non-empty string`,
      );
    }

    const description = panel['description'];
    if (description !== undefined && typeof description !== 'string') {
      throw new Error(
        `Invalid "webUi.panels[${i}].description": expected a string`,
      );
    }

    const surface = panel['surface'];
    if (
      typeof surface !== 'string' ||
      !ALLOWED_SURFACES.has(surface as ExtensionWebUiPanelSurface)
    ) {
      throw new Error(
        `Invalid "webUi.panels[${i}].surface": expected "right-panel" or "extension-detail"`,
      );
    }

    resolveExtensionWebUiFilePath(
      extensionDir,
      panel['entry'] as string,
      `panels[${i}].entry`,
      ['.html', '.htm'],
    );
  }
}

function readBoundedUtf8File(
  filePath: string,
  maxBytes: number,
  label: string,
): string {
  const fd = openSyncNoFollow(filePath, { nonBlocking: true });
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`Expected a regular file for ${label}`);
    }
    if (stat.size > maxBytes) {
      throw new Error(
        `File for ${label} exceeds maximum allowed size of ${maxBytes} bytes (${stat.size} bytes)`,
      );
    }
    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    let totalRead = 0;
    while (totalRead <= maxBytes) {
      const bytesRead = fs.readSync(
        fd,
        buffer,
        totalRead,
        buffer.length - totalRead,
        null,
      );
      if (bytesRead === 0) break;
      totalRead += bytesRead;
    }
    if (totalRead > maxBytes) {
      throw new Error(
        `File for ${label} exceeds maximum allowed size of ${maxBytes} bytes`,
      );
    }
    return buffer.subarray(0, totalRead).toString('utf-8');
  } finally {
    fs.closeSync(fd);
  }
}

export function readExtensionWebUiPanelHtml(
  extensionDir: string,
  panel: ExtensionWebUiPanelConfig,
): string {
  const label = `panel "${panel.id}" entry`;
  const targetPath = resolveExtensionWebUiFilePath(
    extensionDir,
    panel.entry,
    label,
    ['.html', '.htm'],
  );
  try {
    return readBoundedUtf8File(
      targetPath,
      MAX_EXTENSION_WEB_UI_HTML_BYTES,
      label,
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new Error(
        `Web UI panel "${panel.id}" entry file not found: ${panel.entry}`,
      );
    }
    if (code === 'EISDIR') {
      throw new Error(`Expected a regular file for ${label}`);
    }
    if (code === 'ELOOP') {
      throw new Error(
        `Invalid webUi ${label}: "${panel.entry}" symlink escapes the extension directory`,
      );
    }
    if (isUnverifiableIdentityError(error)) {
      throw new Error(
        `Invalid webUi ${label}: unable to verify file identity safely`,
      );
    }
    throw error;
  }
}

export function readExtensionWebUiDetailMarkdown(
  extensionDir: string,
  webUi: ExtensionWebUiConfig | undefined,
): string | undefined {
  if (!webUi?.detailMarkdown) return undefined;
  try {
    const targetPath = resolveExtensionWebUiFilePath(
      extensionDir,
      webUi.detailMarkdown,
      'detailMarkdown',
      ['.md'],
    );
    return readBoundedUtf8File(
      targetPath,
      MAX_EXTENSION_WEB_UI_MARKDOWN_BYTES,
      'detailMarkdown',
    );
  } catch {
    return undefined;
  }
}
