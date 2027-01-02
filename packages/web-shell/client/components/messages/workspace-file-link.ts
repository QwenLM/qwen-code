/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createContext,
  createElement,
  useContext,
  useEffect,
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
  baseCwd?: string;
  stat?: (workspacePath: string) => Promise<{ type: string }>;
  captureOwner?: () => { isCurrent: () => boolean };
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
  options: { workspaceCwd: string | undefined; baseCwd?: string },
): string[] {
  if (!options.workspaceCwd) return [];
  const wsRoot = parseAbsoluteRoot(options.workspaceCwd);
  if (!wsRoot) return [];

  const parsedBase = options.baseCwd
    ? parseAbsoluteRoot(options.baseCwd)
    : null;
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

function extractFileName(workspacePath: string): string {
  const parts = workspacePath.split('/').filter(Boolean);
  return parts.at(-1) ?? workspacePath;
}

export function useWorkspaceFileLinkHandler({
  workspaceCwd,
  baseCwd,
  stat,
  captureOwner,
  onOpenFile,
}: UseWorkspaceFileLinkHandlerOptions): WorkspaceFileLinkHandler | null {
  const statRef = useRef(stat);
  statRef.current = stat;
  const captureOwnerRef = useRef(captureOwner);
  captureOwnerRef.current = captureOwner;
  const onOpenFileRef = useRef(onOpenFile);
  onOpenFileRef.current = onOpenFile;
  const requestSeqRef = useRef(0);
  const hasOnOpenFile = Boolean(onOpenFile);

  useEffect(
    () => () => {
      requestSeqRef.current += 1;
    },
    [workspaceCwd, baseCwd, hasOnOpenFile],
  );

  return useMemo(() => {
    if (!workspaceCwd || !hasOnOpenFile) return null;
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
        if (candidates.length === 0) return false;
        const openFile = onOpenFileRef.current;
        if (!openFile) return false;

        const requestSeq = ++requestSeqRef.current;
        const probeStat = statRef.current;
        if (candidates.length === 1 || !probeStat) {
          openFile({
            name: extractFileName(candidates[0]),
            workspacePath: candidates[0],
          });
          return true;
        }

        const owner = captureOwnerRef.current?.();
        const isCurrent = () =>
          requestSeqRef.current === requestSeq &&
          (owner ? owner.isCurrent() : true);

        void (async () => {
          for (const candidate of candidates) {
            try {
              const info = await probeStat(candidate);
              if (!isCurrent()) return;
              if (info.type === 'file') {
                onOpenFileRef.current?.({
                  name: extractFileName(candidate),
                  workspacePath: candidate,
                });
                return;
              }
            } catch {
              if (!isCurrent()) return;
            }
          }
          if (!isCurrent()) return;
          onOpenFileRef.current?.({
            name: extractFileName(candidates[0]),
            workspacePath: candidates[0],
          });
        })();
        return true;
      },
    };
  }, [workspaceCwd, baseCwd, hasOnOpenFile]);
}
