/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { tildeifyPath } from '@qwen-code/qwen-code-core/utils/paths.js';
import { CONTEXT_FILES_ANNOUNCEMENT_PREFIX } from './commandUtils.js';

export type ParsedSystemNotice =
  | {
      kind: 'context-files';
      files: string[];
      shortLabels: string[];
    }
  | {
      kind: 'extension-update';
      count: number;
      summary: string;
      command: string;
    }
  | {
      kind: 'app-update';
      summary: string;
      actionHint?: string;
      command?: string;
    }
  | {
      kind: 'model-switch';
      model: string;
      isRuntime: boolean;
      scopeSuffix?: string;
      authType?: string;
      provider?: string;
      baseUrl?: string;
      apiKey?: string;
    }
  | {
      kind: 'command-notice';
      tag: string;
      body: string;
      command: string;
    }
  | {
      kind: 'tagged-info';
      tag: 'model' | 'config';
      body: string;
    }
  | {
      kind: 'plain';
      text: string;
    };

const EXTENSION_UPDATE_RE =
  /^You have (\d+) extensions? with an update available(?:,\s*run\s+"(\/[^"]+)")?.*$/i;

const APP_UPDATE_RE = /^Qwen Code update available!\s*(.+)$/i;

const INLINE_COMMAND_RE =
  /\b(?:run|use)\s+(?:"(\/[a-z][a-z0-9-]*(?:\s+[a-z0-9-]+)*)"|(\/[a-z][a-z0-9-]*))/i;

const MODEL_INFO_RE =
  /^(?:Kept model as\b|Switched (?:to )?model\b|(?:Fast|Vision|Voice|Image|Video|Advisor|Compaction) model\b)/i;

const CONFIG_INFO_RE =
  /^(?:Status line\b|Theme set to\b|Settings\b|Output style\b|Approval mode\b|Language\b)/i;

export function formatShortContextFileLabel(
  filePath: string,
  workingDirectory?: string,
): string {
  const trimmed = filePath.trim();
  if (!trimmed) return trimmed;
  if (workingDirectory) {
    const rel = path.relative(workingDirectory, trimmed);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return rel;
    }
  }
  const tilde = tildeifyPath(trimmed);
  if (tilde.startsWith('~/')) {
    return tilde;
  }
  return path.basename(trimmed) || trimmed;
}

const renderedBannerContextFilesByConfig = new WeakMap<
  object,
  readonly string[]
>();

/**
 * Record the context file list that the Ink `<Header>` actually painted into
 * `<Static>`. Because Ink `<Static>` does not re-render when lazy context
 * discovery finishes on the first prompt, `StatusMessages` must compare
 * against what the banner actually painted rather than the live config list.
 */
export function recordRenderedBannerContextFiles(
  config: object,
  files: readonly string[],
): void {
  renderedBannerContextFilesByConfig.set(config, [...files]);
}

export function getRenderedBannerContextFiles(
  config: object,
): readonly string[] {
  return renderedBannerContextFilesByConfig.get(config) ?? [];
}

export function isSameContextFileSet(
  a: readonly string[],
  b: readonly string[],
): boolean {
  if (a.length === 0 || a.length !== b.length) return false;
  const normalize = (p: string) => path.normalize(p.trim());
  const setA = new Set(a.map(normalize));
  if (setA.size !== b.length) return false;
  return b.every((item) => setA.has(normalize(item)));
}

function parseModelSwitchNotice(
  trimmed: string,
): Extract<ParsedSystemNotice, { kind: 'model-switch' }> | null {
  const lines = trimmed
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 1) {
    const singleMatch = lines[0].match(
      /^(?:Using (runtime )?)?Model:\s*(.+)$/i,
    );
    if (!singleMatch) return null;
    const raw = singleMatch[2].trim();
    const scopeMatch = raw.match(/^(.*?)\s+(\((?:this project|global)\))$/i);
    return {
      kind: 'model-switch',
      model: scopeMatch ? scopeMatch[1].trim() : raw,
      scopeSuffix: scopeMatch?.[2],
      isRuntime: Boolean(singleMatch[1]),
    };
  }

  let authType: string | undefined;
  let model: string | undefined;
  let isRuntime = false;
  let scopeSuffix: string | undefined;
  let provider: string | undefined;
  let baseUrl: string | undefined;
  let apiKey: string | undefined;

  for (const line of lines) {
    const authMatch = line.match(/^authType:\s*(.+)$/i);
    if (authMatch) {
      authType = authMatch[1].trim();
      continue;
    }
    const usingMatch = line.match(/^Using (runtime )?model:\s*(.+)$/i);
    if (usingMatch) {
      isRuntime = Boolean(usingMatch[1]);
      const raw = usingMatch[2].trim();
      const scopeMatch = raw.match(/^(.*?)\s+(\((?:this project|global)\))$/i);
      model = scopeMatch ? scopeMatch[1].trim() : raw;
      scopeSuffix = scopeMatch?.[2];
      continue;
    }
    const providerMatch = line.match(/^Provider:\s*(.+)$/i);
    if (providerMatch) {
      provider = providerMatch[1].trim();
      continue;
    }
    const urlMatch = line.match(/^Base URL:\s*(.+)$/i);
    if (urlMatch) {
      baseUrl = urlMatch[1].trim();
      continue;
    }
    const keyMatch = line.match(/^API key:\s*(.+)$/i);
    if (keyMatch) {
      apiKey = keyMatch[1].trim();
      continue;
    }
    return null;
  }

  if (!model) return null;
  return {
    kind: 'model-switch',
    model,
    isRuntime,
    scopeSuffix,
    authType,
    provider,
    baseUrl,
    apiKey,
  };
}

/**
 * Classifies well-known startup/system `info` notices so both Ink and OpenTUI
 * render them as quiet, structured, interactive rows instead of raw bulleted
 * white prose.
 */
export function parseSystemNotice(
  text: string,
  workingDirectory?: string,
): ParsedSystemNotice {
  const trimmed = text.trim();
  if (!trimmed) {
    return { kind: 'plain', text };
  }

  if (trimmed.startsWith(CONTEXT_FILES_ANNOUNCEMENT_PREFIX)) {
    const rest = trimmed.slice(CONTEXT_FILES_ANNOUNCEMENT_PREFIX.length).trim();
    const files = rest
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
    if (files.length > 0) {
      return {
        kind: 'context-files',
        files,
        shortLabels: files.map((file) =>
          formatShortContextFileLabel(file, workingDirectory),
        ),
      };
    }
  }

  const extMatch = trimmed.match(EXTENSION_UPDATE_RE);
  if (extMatch) {
    const count = Number.parseInt(extMatch[1], 10);
    const command = extMatch[2] || '/extensions list';
    return {
      kind: 'extension-update',
      count,
      summary:
        count === 1 ? '1 extension available' : `${count} extensions available`,
      command,
    };
  }

  const lines = trimmed
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const appUpdateMatch = lines[0]?.match(APP_UPDATE_RE);
  if (appUpdateMatch) {
    const versions = appUpdateMatch[1].trim();
    const isGitClone = /git pull|local git clone/i.test(trimmed);
    return {
      kind: 'app-update',
      summary: versions
        ? `${versions} available`
        : 'Qwen Code update available',
      actionHint: isGitClone ? 'git pull' : undefined,
      command: isGitClone ? undefined : '/update',
    };
  }

  const modelSwitch = parseModelSwitchNotice(trimmed);
  if (modelSwitch) {
    return modelSwitch;
  }

  // Only promote concise single-line operational notices with a clear `/cmd`
  // hint (e.g. `/reload-plugins`, `/update`). Multi-line messages stay plain.
  if (!trimmed.includes('\n') && trimmed.length <= 200) {
    const cmdMatch = trimmed.match(INLINE_COMMAND_RE);
    if (cmdMatch) {
      const command = cmdMatch[1] ?? cmdMatch[2];
      if (!command) return { kind: 'plain', text };
      const cleanedBody = trimmed
        .replace(
          new RegExp(
            `[,;.\\s—-]+(?:run|use)\\s+"?${command.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"?(?:\\s+(?:for more information|to apply updates|to retry|to sign in again))?\\.?$`,
            'i',
          ),
          '',
        )
        .trim();
      if (cleanedBody) {
        return {
          kind: 'command-notice',
          tag: 'notice',
          body: cleanedBody,
          command,
        };
      }
    }

    if (MODEL_INFO_RE.test(trimmed)) {
      return { kind: 'tagged-info', tag: 'model', body: trimmed };
    }
    if (CONFIG_INFO_RE.test(trimmed)) {
      return { kind: 'tagged-info', tag: 'config', body: trimmed };
    }
  }

  return { kind: 'plain', text };
}

export function summarizeStartupWarning(warning: string): {
  summary: string;
  hasMore: boolean;
} {
  const alwaysOnMatch = warning.match(
    /Loaded always-on context[^]*?uses about ([\d,]+)\s+tokens,\s+more than ([\d,]+)\s+tokens/i,
  );
  if (alwaysOnMatch) {
    return {
      summary: `Always-on context is ${alwaysOnMatch[1]} tokens (>${alwaysOnMatch[2]} limit)`,
      hasMore: true,
    };
  }
  const firstLine = warning
    .replace(/^warning:\s*/i, '')
    .split('\n')[0]
    ?.trim();
  const text = firstLine || warning.trim();
  const hasMore = warning.includes('\n') || text.length > 92;
  return {
    summary: text.length > 92 ? `${text.slice(0, 89)}…` : text,
    hasMore,
  };
}

export function getSystemNoticeGroup(text: string): string {
  const parsed = parseSystemNotice(text);
  switch (parsed.kind) {
    case 'context-files':
      return 'context';
    case 'extension-update':
    case 'app-update':
      return 'update';
    case 'model-switch':
      return 'model';
    case 'tagged-info':
      return parsed.tag;
    case 'command-notice':
      return parsed.tag;
    default:
      return 'info';
  }
}
