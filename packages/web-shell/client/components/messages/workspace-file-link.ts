/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createContext,
  createElement,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react';

const URL_SCHEME_PREFIX = /^[a-zA-Z][a-zA-Z\d+.-]*:/;
const WINDOWS_DRIVE_ROOT = /^([A-Za-z]):(?:\/(.*))?$/;
const TRAILING_DOT_SEGMENT = /(?:^|\/)\.\.?$/;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export interface ParsedWorkspaceFileLink {
  path: string;
  isAbsolute: boolean;
}

export interface WorkspaceFileLinkHandler {
  canOpen: (link: ParsedWorkspaceFileLink) => boolean;
  open: (link: ParsedWorkspaceFileLink) => boolean;
}

export interface UseWorkspaceFileLinkHandlerOptions {
  workspaceCwd: string | undefined;
  /** null while the session checkout is unresolved. */
  baseCwd?: string | null;
  stat?: (workspacePath: string) => Promise<{ type: string }>;
  captureOwner?: () => { isCurrent: () => boolean };
  onFailure: (error?: unknown) => void;
  onOpenFile:
    | ((file: { name: string; workspacePath: string }) => void)
    | undefined;
}

export const WorkspaceFileLinkOpenerContext =
  createContext<WorkspaceFileLinkHandler | null>(null);

function useWorkspaceFileLinkOpener(): WorkspaceFileLinkHandler | null {
  return useContext(WorkspaceFileLinkOpenerContext);
}

function renderWorkspaceFileLink(
  href: string | undefined,
  handler: WorkspaceFileLinkHandler | null,
  className: string,
  children: ReactNode,
): ReactNode {
  if (!handler) return null;
  const parsed = parseWorkspaceFileLink(href);
  if (!parsed || !handler.canOpen(parsed)) return null;
  const activate = (event: MouseEvent | KeyboardEvent) => {
    event.preventDefault();
    event.stopPropagation();
    handler.open(parsed);
  };
  return createElement(
    'a',
    {
      href: '#',
      role: 'button',
      title: parsed.path,
      className,
      onClick: activate,
      onKeyDown: (event: KeyboardEvent) => {
        if (event.key === ' ') activate(event);
      },
    },
    children,
  );
}

export function useWorkspaceFileLinkNode(
  href: string | undefined,
  className: string,
  children: ReactNode,
  enabled: boolean,
): ReactNode {
  const handler = useWorkspaceFileLinkOpener();
  if (!enabled || !handler) return null;
  return renderWorkspaceFileLink(href, handler, className, children);
}

function safeDecodePath(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function parseWorkspaceFileLink(
  rawHref: string | undefined,
): ParsedWorkspaceFileLink | null {
  if (!rawHref) return null;
  const trimmed = rawHref.trim();
  if (
    !trimmed ||
    trimmed.startsWith('#') ||
    trimmed.startsWith('?') ||
    trimmed.startsWith('//') ||
    URL_SCHEME_PREFIX.test(trimmed)
  ) {
    return null;
  }
  const cutIndex = trimmed.search(/[?#]/);
  const rawPath = cutIndex === -1 ? trimmed : trimmed.slice(0, cutIndex);
  if (!rawPath) return null;

  const decoded = safeDecodePath(rawPath).replace(/\\/g, '/');
  if (
    !decoded ||
    hasControlChar(decoded) ||
    decoded.startsWith('//') ||
    decoded.endsWith('/') ||
    TRAILING_DOT_SEGMENT.test(decoded)
  ) {
    return null;
  }

  return {
    path: decoded,
    isAbsolute: decoded.startsWith('/'),
  };
}

interface NormalizedRoot {
  prefix: string;
  segments: string[];
  caseInsensitive: boolean;
}

function parseAbsoluteRoot(raw: string): NormalizedRoot | null {
  const normalized = raw.trim().replace(/\\/g, '/');
  if (!normalized || hasControlChar(normalized)) return null;
  if (normalized.startsWith('//')) return null;

  const driveMatch = WINDOWS_DRIVE_ROOT.exec(normalized);
  if (driveMatch) {
    const prefix = `${driveMatch[1].toUpperCase()}:/`;
    const rest = driveMatch[2] ?? '';
    return resolveRelativeSegments(
      { prefix, segments: [], caseInsensitive: true },
      rest,
    );
  }

  if (normalized.startsWith('/')) {
    return resolveRelativeSegments(
      { prefix: '/', segments: [], caseInsensitive: false },
      normalized.slice(1),
    );
  }

  return null;
}

function resolveRelativeSegments(
  root: NormalizedRoot,
  relativePath: string,
): NormalizedRoot | null {
  const segments = [...root.segments];
  for (const part of relativePath.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (segments.length === 0) return null;
      segments.pop();
      continue;
    }
    segments.push(part);
  }
  return {
    prefix: root.prefix,
    segments,
    caseInsensitive: root.caseInsensitive,
  };
}

function sameRoot(a: NormalizedRoot, b: NormalizedRoot): boolean {
  if (a.prefix !== b.prefix || a.segments.length !== b.segments.length) {
    return false;
  }
  for (let i = 0; i < a.segments.length; i += 1) {
    const left = a.caseInsensitive
      ? a.segments[i].toLowerCase()
      : a.segments[i];
    const right = a.caseInsensitive
      ? b.segments[i].toLowerCase()
      : b.segments[i];
    if (left !== right) return false;
  }
  return true;
}

function relativeInsideRoot(
  root: NormalizedRoot,
  target: NormalizedRoot,
): string | null {
  if (root.prefix !== target.prefix) return null;
  if (target.segments.length <= root.segments.length) return null;
  for (let i = 0; i < root.segments.length; i += 1) {
    const expected = root.caseInsensitive
      ? root.segments[i].toLowerCase()
      : root.segments[i];
    const actual = root.caseInsensitive
      ? target.segments[i].toLowerCase()
      : target.segments[i];
    if (expected !== actual) return null;
  }
  return target.segments.slice(root.segments.length).join('/');
}

function formatAbsolute(target: NormalizedRoot): string {
  return `${target.prefix}${target.segments.join('/')}`;
}

export function resolveWorkspaceFileLinkCandidates(
  parsed: ParsedWorkspaceFileLink,
  options: { workspaceCwd: string | undefined; baseCwd?: string | null },
): string[] {
  if (!options.workspaceCwd) return [];
  if (options.baseCwd === null && !parsed.isAbsolute) return [];
  const wsRoot = parseAbsoluteRoot(options.workspaceCwd);
  if (!wsRoot) return [];

  const parsedBase = options.baseCwd
    ? parseAbsoluteRoot(options.baseCwd)
    : null;
  if (options.baseCwd && !parsedBase) return [];
  const effectiveBase = parsedBase ?? wsRoot;
  const baseDiffers = parsedBase !== null && !sameRoot(parsedBase, wsRoot);

  if (parsed.isAbsolute) {
    const absTarget = resolveRelativeSegments(
      { prefix: '/', segments: [], caseInsensitive: false },
      parsed.path.slice(1),
    );
    if (!absTarget) return [];
    const relToWs = relativeInsideRoot(wsRoot, absTarget);
    if (relToWs) return [relToWs];
    if (baseDiffers && relativeInsideRoot(effectiveBase, absTarget)) {
      return [formatAbsolute(absTarget)];
    }
    return [];
  }

  const candidates: string[] = [];
  const fromBase = resolveRelativeSegments(effectiveBase, parsed.path);
  if (fromBase) {
    const relToWs = relativeInsideRoot(wsRoot, fromBase);
    if (relToWs) {
      candidates.push(relToWs);
    } else if (baseDiffers && relativeInsideRoot(effectiveBase, fromBase)) {
      candidates.push(formatAbsolute(fromBase));
    }
  }

  if (baseDiffers) {
    const fromWs = resolveRelativeSegments(wsRoot, parsed.path);
    if (fromWs) {
      const relToWs = relativeInsideRoot(wsRoot, fromWs);
      if (relToWs && !candidates.includes(relToWs)) {
        candidates.push(relToWs);
      }
    }
  }

  return candidates;
}

function isMissingFile(error: unknown): boolean {
  const failure = error as { status?: number; body?: { errorKind?: string } };
  return (
    failure?.status === 404 && failure.body?.errorKind === 'path_not_found'
  );
}

export function useWorkspaceFileLinkHandler(
  options: UseWorkspaceFileLinkHandlerOptions,
): WorkspaceFileLinkHandler | null {
  const { workspaceCwd, baseCwd, stat } = options;
  const enabled = Boolean(options.onOpenFile);
  const latest = useRef(options);
  const sequence = useRef(0);

  useLayoutEffect(() => {
    latest.current = options;
  });
  useLayoutEffect(
    () => () => {
      sequence.current += 1;
    },
    [workspaceCwd, baseCwd, stat, enabled],
  );

  return useMemo(() => {
    if (!workspaceCwd || !stat || !enabled) return null;
    const resolutionOpts = { workspaceCwd, baseCwd };
    return {
      canOpen(link) {
        return (
          resolveWorkspaceFileLinkCandidates(link, resolutionOpts).length > 0
        );
      },
      open(link) {
        const candidates = resolveWorkspaceFileLinkCandidates(
          link,
          resolutionOpts,
        );
        if (!candidates.length) return false;
        const request = ++sequence.current;
        const owner = latest.current.captureOwner?.();
        const isCurrent = () =>
          sequence.current === request && (!owner || owner.isCurrent());

        void (async () => {
          for (const [index, workspacePath] of candidates.entries()) {
            let info;
            try {
              info = await stat(workspacePath);
            } catch (error) {
              if (!isCurrent()) return;
              if (index + 1 < candidates.length && isMissingFile(error))
                continue;
              latest.current.onFailure(error);
              return;
            }
            if (!isCurrent()) return;
            if (info.type !== 'file') {
              latest.current.onFailure();
              return;
            }
            latest.current.onOpenFile?.({
              name: workspacePath.slice(workspacePath.lastIndexOf('/') + 1),
              workspacePath,
            });
            return;
          }
        })();
        return true;
      },
    };
  }, [workspaceCwd, baseCwd, stat, enabled]);
}
