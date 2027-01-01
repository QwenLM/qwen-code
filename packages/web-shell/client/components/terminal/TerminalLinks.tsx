/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Terminal } from '@xterm/xterm';
import type { DaemonCapabilities } from '@qwen-code/sdk/daemon';
import type { DaemonFileScope } from '../artifacts/daemon-workspace-files';
import { resolveArtifactWorkspaceOwner } from '../artifacts/artifact-workspace-target';
import { isLocalDaemon } from '../../config/daemon';
import { useI18n } from '../../i18n';
import { isDesktopShell } from '../../utils/externalOpen';
import { workspaceRelativeChangePath } from '../artifacts/workspace-file-changes';
import { isLoopbackPreviewUrl } from '../preview/preview-bridge';
import { parseWebPreviewUrl } from '../preview/web-preview';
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

function target(
  text: string,
  { baseUrl, cwd, fileRoot, remote, openWeb, openFile }: TerminalLinkActions,
) {
  if (text.length > 4096 || /[\s\p{Cc}\p{Cf}]/u.test(text)) return;
  if (/^https?:\/\//i.test(text)) {
    if (!openWeb || text.includes('\\')) return;
    const url = parseWebPreviewUrl(text, window.location.href, baseUrl);
    if (!url) return;
    if (
      isLoopbackPreviewUrl(url) ||
      url.hostname.endsWith('.localhost') ||
      url.hostname === '0.0.0.0' ||
      url.hostname === 'host.docker.internal'
    ) {
      if (
        remote ||
        !(isDesktopShell() || isLocalDaemon()) ||
        !isLoopbackPreviewUrl(new URL(baseUrl, window.location.href))
      )
        return;
    }
    return { label: url.href, web: true, open: () => openWeb(url.href) };
  }
  const root = fileRoot ?? cwd;
  if (!openFile || !/^(?:[a-z]:[\\/]|\/)/i.test(root)) return;
  const match =
    /^((?:[a-z]:[\\/])?[\p{L}\p{N}_.@+$\\/[\]-]+?)(?::([1-9]\d{0,8})(?::([1-9]\d{0,8}))?)?$/iu.exec(
      text,
    );
  if (!match) return;
  const [, raw, line, column] = match;
  const hostLike = raw.replace(/\.+$/, '');
  if (
    /^(?:\\|\/\/)|[\\/]$/.test(raw) ||
    (!line && !/[\\/]|\.[\p{L}\p{N}]+$/u.test(raw)) ||
    (line &&
      !/[\\/]/.test(raw) &&
      (/(?:^|\.)localhost$/i.test(hostLike) ||
        /^(?:\d{1,3}\.){3}\d{1,3}$/.test(hostLike))) ||
    (/[[\]]/.test(raw) && !/\.[\p{L}\p{N}]+$/u.test(raw))
  )
    return;
  const path = workspaceRelativeChangePath(raw, root);
  if (!path) return;
  const location = line
    ? { line: Number(line), column: column ? Number(column) : undefined }
    : undefined;
  return {
    label: `${root.replace(/[\\/]$/, '')}/${path}${text.slice(raw.length)}`,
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
      {t(link.web ? 'webPreview.title' : 'turnOutputs.preview')}: {link.label}
    </Button>
  );
}
