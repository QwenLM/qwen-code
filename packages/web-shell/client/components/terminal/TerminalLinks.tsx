/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Terminal } from '@xterm/xterm';
import type { DaemonCapabilities } from '@qwen-code/sdk/daemon';
import type { DaemonFileScope } from '../artifacts/daemon-workspace-files';
import { resolveArtifactWorkspaceOwner } from '../artifacts/artifact-workspace-target';
import { isLocalDaemon, isLoopbackHostname } from '../../config/daemon';
import { useI18n } from '../../i18n';
import { isDesktopShell } from '../../utils/externalOpen';
import { workspaceRelativeChangePath } from '../artifacts/workspace-file-changes';
import {
  isLoopbackPreviewHost,
  parseWebPreviewUrl,
} from '../preview/web-preview';
import { Button } from '../ui/button';

export interface FilePreviewLocation {
  line: number;
  column?: number;
}

export interface TerminalLinkActions {
  baseUrl: string;
  remote: boolean;
  cwd: string;
  fileRoot?: string;
  openWeb?: (url: string) => void;
  openFile?: (path: string, location?: FilePreviewLocation) => void;
}

export function terminalLinks(
  {
    baseUrl,
    capabilities,
  }: { baseUrl: string; capabilities?: DaemonCapabilities },
  cwd: string | undefined,
  scope: DaemonFileScope,
  preview: (
    path: string,
    cwd: string,
    id: string | undefined,
    scopeId: string,
    location?: FilePreviewLocation,
  ) => void,
  openWeb?: (url: string) => void,
): TerminalLinkActions | undefined {
  const owner = resolveArtifactWorkspaceOwner(capabilities, cwd);
  if (!owner) return;
  const files =
    scope &&
    scope.cwd === owner.cwd &&
    scope.workspaceCwd === owner.cwd &&
    scope.workspaceId === owner.id
      ? scope
      : undefined;
  if (!files && !openWeb) return;
  const entry = capabilities?.workspaces?.find(
    (workspace) => workspace.id === owner.id,
  );
  const ssh = entry?.ssh;
  return {
    cwd: owner.cwd,
    ...(ssh?.directory ? { fileRoot: ssh.directory } : {}),
    baseUrl,
    remote: Boolean(ssh),
    openWeb,
    openFile: files
      ? (path, location) =>
          preview(path, owner.cwd, owner.id, files.id, location)
      : undefined,
  };
}

function isSuppressedRemoteHost(hostname: string) {
  const host = hostname.toLowerCase().replace(/\.+$/, '');
  return isLoopbackPreviewHost(host) || host === '::1';
}

function isBareHostTarget(raw: string) {
  if (/[\\/]/.test(raw)) return false;
  const host = raw.toLowerCase().replace(/\.+$/, '');
  if (!host) return false;
  if (isSuppressedRemoteHost(host)) return true;
  if (host === 'localhost') return true;
  const parts = host.split('.');
  if (
    parts.length > 1 &&
    parts.length <= 4 &&
    parts.every((part) => /^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(part))
  ) {
    return true;
  }
  return /^(?:0x[0-9a-f]+|\d+)$/i.test(host);
}

const BARE_SOURCE_EXTENSIONS = new Set([
  'adoc',
  'astro',
  'bash',
  'bat',
  'c',
  'cc',
  'cfg',
  'cjs',
  'clj',
  'cljs',
  'cmd',
  'conf',
  'cpp',
  'cs',
  'css',
  'csv',
  'cts',
  'cxx',
  'dart',
  'diff',
  'doc',
  'docx',
  'env',
  'erl',
  'ex',
  'exs',
  'fish',
  'fs',
  'gif',
  'go',
  'gql',
  'gradle',
  'graphql',
  'h',
  'hh',
  'hpp',
  'hs',
  'htm',
  'html',
  'ini',
  'java',
  'jpeg',
  'jpg',
  'js',
  'json',
  'json5',
  'jsonc',
  'jsx',
  'kt',
  'kts',
  'less',
  'lock',
  'log',
  'lua',
  'm',
  'markdown',
  'md',
  'mdx',
  'mjs',
  'ml',
  'mts',
  'nim',
  'org',
  'patch',
  'pdf',
  'php',
  'pl',
  'pm',
  'png',
  'ppt',
  'pptx',
  'properties',
  'proto',
  'ps1',
  'py',
  'pyi',
  'r',
  'rb',
  'rs',
  'rst',
  'sass',
  'scala',
  'scss',
  'sh',
  'sql',
  'svelte',
  'svg',
  'swift',
  'tex',
  'toml',
  'ts',
  'tsv',
  'tsx',
  'txt',
  'vue',
  'webp',
  'xls',
  'xlsx',
  'xml',
  'yaml',
  'yml',
  'zsh',
]);

function hasClosedSourceExtension(raw: string) {
  const dot = raw.lastIndexOf('.');
  return (
    dot > 0 &&
    dot < raw.length - 1 &&
    BARE_SOURCE_EXTENSIONS.has(raw.slice(dot + 1).toLowerCase())
  );
}

function isBareFileTarget(raw: string, hasLine: boolean) {
  return hasClosedSourceExtension(raw) || (hasLine && /^[a-zA-Z]$/.test(raw));
}

function target(
  text: string,
  { baseUrl, cwd, fileRoot, remote, openWeb, openFile }: TerminalLinkActions,
) {
  if (text.length > 4096 || /[\s\p{Cc}\p{Cf}]/u.test(text)) return;
  if (/^https?:\/\//i.test(text)) {
    if (!openWeb || text.includes('\\')) return;
    const url = parseWebPreviewUrl(text, window.location.href, baseUrl);
    if (!url) return;
    if (isSuppressedRemoteHost(url.hostname)) {
      if (
        remote ||
        !(isDesktopShell() || isLocalDaemon()) ||
        !isLoopbackHostname(new URL(baseUrl, window.location.href).hostname)
      )
        return;
    }
    return { label: url.href, web: true, open: () => openWeb(url.href) };
  }
  const root = fileRoot ?? cwd;
  if (!openFile || !/^(?:[a-z]:[\\/]|\/|\\\\)/i.test(root)) return;
  const windowsSeparators = !/^\/(?!\/)/.test(root);
  if (windowsSeparators && /^[a-zA-Z]:(?![\\/])/.test(text)) return;
  const match =
    /^((?:[a-z]:[\\/])?[\p{L}\p{N}_.@+$\\/[\]-]+?)(?::([1-9]\d{0,8})(?::([1-9]\d{0,8}))?)?$/iu.exec(
      text,
    );
  if (!match) return;
  const [, raw, line, column] = match;
  const file = windowsSeparators ? raw.replaceAll('\\', '/') : raw;
  if (
    file.startsWith('//') ||
    raw.startsWith('\\\\') ||
    file.endsWith('/') ||
    (windowsSeparators && raw.startsWith('\\')) ||
    (!/[\\/]/.test(raw) && !isBareFileTarget(raw, Boolean(line))) ||
    isBareHostTarget(raw) ||
    (/[[\]]/.test(raw) && !/\.[\p{L}\p{N}]+$/u.test(raw))
  )
    return;
  const path = workspaceRelativeChangePath(raw, root);
  if (!path) return;
  const location = line
    ? { line: Number(line), column: column ? Number(column) : undefined }
    : undefined;
  const labelRoot = root.replace(windowsSeparators ? /[\\/]$/ : /\/$/, '');
  const label = windowsSeparators
    ? `${labelRoot.replaceAll('/', '\\')}\\${path.replaceAll('/', '\\')}`
    : `${labelRoot}/${path}`;
  return {
    label: `${label}${text.slice(raw.length)}`,
    web: false,
    open: () => openFile(path, location),
  };
}

export function TerminalLinks({
  selection,
  term,
  links,
}: {
  selection: string;
  term: Terminal;
  links: TerminalLinkActions;
}) {
  const { t } = useI18n();
  const link = target(selection.trim(), links);
  if (!link) return null;
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      className="h-auto max-w-full whitespace-normal break-all text-left"
      onClick={() => {
        if (term.getSelection() === selection) link.open();
      }}
    >
      {t(link.web ? 'webPreview.title' : 'turnOutputs.preview')}:{' '}
      <bdi dir="ltr" className="break-all">
        {link.label}
      </bdi>
    </Button>
  );
}
