/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isWithinRoot(rootPath: string, candidatePath: string): boolean {
  const rel = path.relative(rootPath, candidatePath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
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
  if (!isWithinRoot(resolvedRoot, resolvedTarget)) {
    throw new Error(
      `Invalid webUi ${fieldLabel}: "${relativePath}" escapes the extension directory`,
    );
  }

  const realRoot = fs.existsSync(resolvedRoot)
    ? fs.realpathSync(resolvedRoot)
    : resolvedRoot;
  if (fs.existsSync(resolvedTarget)) {
    const realTarget = fs.realpathSync(resolvedTarget);
    if (!isWithinRoot(realRoot, realTarget)) {
      throw new Error(
        `Invalid webUi ${fieldLabel}: "${relativePath}" symlink escapes the extension directory`,
      );
    }
    return realTarget;
  }
  const parentDir = path.dirname(resolvedTarget);
  if (fs.existsSync(parentDir)) {
    const realParent = fs.realpathSync(parentDir);
    if (realParent !== realRoot && !isWithinRoot(realRoot, realParent)) {
      throw new Error(
        `Invalid webUi ${fieldLabel}: "${relativePath}" parent symlink escapes the extension directory`,
      );
    }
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

function readBoundedUtf8File(filePath: string, maxBytes: number): string {
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) {
    throw new Error(`Expected a regular file at ${filePath}`);
  }
  if (stat.size > maxBytes) {
    throw new Error(
      `File exceeds maximum allowed size of ${maxBytes} bytes (${stat.size} bytes)`,
    );
  }
  const content = fs.readFileSync(filePath);
  if (content.byteLength > maxBytes) {
    throw new Error(
      `File exceeds maximum allowed size of ${maxBytes} bytes (${content.byteLength} bytes)`,
    );
  }
  return content.toString('utf-8');
}

export function readExtensionWebUiPanelHtml(
  extensionDir: string,
  panel: ExtensionWebUiPanelConfig,
): string {
  const targetPath = resolveExtensionWebUiFilePath(
    extensionDir,
    panel.entry,
    `panel "${panel.id}" entry`,
    ['.html', '.htm'],
  );
  if (!fs.existsSync(targetPath)) {
    throw new Error(
      `Web UI panel "${panel.id}" entry file not found: ${panel.entry}`,
    );
  }
  return readBoundedUtf8File(targetPath, MAX_EXTENSION_WEB_UI_HTML_BYTES);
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
    if (!fs.existsSync(targetPath)) return undefined;
    return readBoundedUtf8File(targetPath, MAX_EXTENSION_WEB_UI_MARKDOWN_BYTES);
  } catch {
    return undefined;
  }
}
