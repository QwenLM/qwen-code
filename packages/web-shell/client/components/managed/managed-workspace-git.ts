import type {
  DaemonGitLog,
  DaemonWorkspaceGitDiff,
  DaemonWorkspaceGitDiffHunks,
  DaemonWorkspaceGitStatus,
} from '@qwen-code/sdk/daemon';
import type {
  Request as InspectRequest,
  Result as InspectResult,
} from './git/changes/SessionChanges';
import { sanitizeControlChars } from '../messages/toolFormatting';

export function escapeLiteralPath(path: string) {
  return sanitizeControlChars(path.replaceAll('\\', '\\\\'))
    .replace(
      /(?! )[\p{Zs}\p{Zl}\p{Zp}\u061c\u200b-\u200f\u2060-\u2064\ufeff]/gu,
      (ch) => `\\u${ch.codePointAt(0)!.toString(16).padStart(4, '0')}`,
    )
    .replaceAll('\t', '\\t')
    .replaceAll('\n', '\\n')
    .replace(/ {2,}|^ | $/g, (spaces) => '\\x20'.repeat(spaces.length));
}

export type Locator =
  | { sessionId: string }
  | { workspaceId: string; cwdRelative: string };

export interface GitScope {
  workspaceId: string;
  cwdRelative: string;
  sessionId?: string;
  worktreeId?: string;
  worktreeRevision?: number;
}

export class InvalidWorkspaceGitCapabilitiesError extends Error {}

export function normalizeGitCwd(value: string): string {
  const hasControl = [...value].some((ch) => {
    const code = ch.codePointAt(0)!;
    return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
  });
  if (
    value.length < 1 ||
    [...value].length > 1024 ||
    hasControl ||
    value.includes('\\') ||
    value.startsWith('/') ||
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
      value,
    )
  )
    throw new Error('Invalid relative directory');
  const segments: string[] = [];
  for (const segment of value.split('/')) {
    if (segment === '..') throw new Error('Invalid relative directory');
    if (!segment || segment === '.') continue;
    segments.push(segment);
  }
  const joined = segments.join('/');
  if (/^[A-Za-z]:/.test(joined)) throw new Error('Invalid relative directory');
  return joined || '.';
}

export type Query =
  | { operation: 'status' }
  | { operation: 'diff' }
  | { operation: 'diffFile'; path: string }
  | { operation: 'log'; skip?: number; limit?: number };

type Public<T> = Omit<T, 'workspaceCwd' | 'worktreeSupported'>;
type Status = Pick<
  DaemonWorkspaceGitStatus,
  'hasUpstream' | 'ahead' | 'behind' | 'stashCount' | 'operation' | 'computedAt'
> & {
  v: 2;
  branch: string;
  detached: boolean;
  hasHead: boolean;
  staged: number;
  unstaged: number;
  untracked: number;
  conflicted: number;
};

export type Result =
  | { operation: 'status'; data: Status }
  | { operation: 'diff'; data: Public<DaemonWorkspaceGitDiff> }
  | { operation: 'diffFile'; data: Public<DaemonWorkspaceGitDiffHunks> }
  | { operation: 'log'; data: Public<DaemonGitLog> };

export interface WorkspaceGitHubCredentialStatus {
  workspaceId: string;
  configured: boolean;
  source: 'workspace' | 'channel' | 'local_gh' | 'none';
  host?: string | null;
  localGhFallbackEnabled: boolean;
}

export type ControlRequest =
  | import('./git/index/CommitChanges').Request
  | import('./git/refs/BranchesRemotes').Request;
export type ControlResult =
  | import('./git/index/CommitChanges').Result
  | import('./git/refs/BranchesRemotes').Result;
export type Preview = { operation: 'preview' | 'refs' };

export interface WorkspaceGitControls {
  previewWorkspaceGit?(
    request: Extract<ControlRequest, Preview>,
    signal: AbortSignal,
  ): Promise<Extract<ControlResult, Preview>>;
  mutateWorkspaceGit?(
    request: Exclude<ControlRequest, Preview>,
    signal: AbortSignal,
  ): Promise<Exclude<ControlResult, Preview>>;
}

export interface WorkspaceGitReadClient extends WorkspaceGitControls {
  inspectWorkspaceGit?(
    request: InspectRequest,
    signal?: AbortSignal,
  ): Promise<InspectResult>;
  readWorkspaceGit(
    request: Locator & Query,
    signal?: AbortSignal,
  ): Promise<Result>;
  getWorkspaceGitHubCredentialStatus(
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<WorkspaceGitHubCredentialStatus>;
  setWorkspaceGitHubCredential(
    request: {
      workspaceId: string;
      token?: string;
      host?: string;
      clear?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<WorkspaceGitHubCredentialStatus>;
}
