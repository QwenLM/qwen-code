/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonCapabilities,
  DaemonClient,
  DaemonSessionPrInfo,
} from '@qwen-code/sdk/daemon';
import type { DaemonCommandInfo } from '../daemon/session/types';

const BARE_PR_NUMBER_PATTERN = /^[1-9]\d{0,8}$/;
const HASH_PR_NUMBER_PATTERN = /^#([1-9]\d*)$/;
const PR_URL_PATH =
  /^\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d*)(?:\/|\.diff$|\.patch$|$)/;
const SESSION_PR_URL_MAX_LENGTH = 2048;

export type ParsedPrCommandInput =
  | { kind: 'list' }
  | { kind: 'number'; number: number }
  | { kind: 'url'; number: number; url: string }
  | { kind: 'invalid' };

export type DirectPrTranslator = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

export interface DirectPrCommandParams {
  rawArgs: string;
  sessionId: string;
  clientId?: string;
  workspaceCwd: string;
  worktreePath?: string;
  client: DaemonClient;
  capabilities?: DaemonCapabilities | null;
  t: DirectPrTranslator;
}

export interface DirectPrCommandResult {
  message: string;
  boundPrs?: DaemonSessionPrInfo[];
}

/**
 * Returns false only when the live command list shows a custom/project/user
 * command shadowing the built-in `/pr` command.
 */
export function isBuiltinPrCommand(
  commands?: ReadonlyArray<Pick<DaemonCommandInfo, 'name' | 'source'>>,
): boolean {
  const match = commands?.find((command) => command.name === 'pr');
  return match === undefined || match.source === 'builtin-command';
}

/**
 * Shared gate for both main chat (`App.tsx`) and split/side-task panes
 * (`ChatPane.tsx`). Only workspace sessions with an unshadowed built-in `/pr`
 * take the direct control-plane fast path; standalone and Live sessions fall
 * through to the existing daemon prompt path.
 */
export function canRunDirectPrCommand(params: {
  sessionContextKind?: string;
  workspaceCwd?: string;
  commands?: ReadonlyArray<Pick<DaemonCommandInfo, 'name' | 'source'>>;
}): boolean {
  if (!params.workspaceCwd) return false;
  if (
    params.sessionContextKind !== undefined &&
    params.sessionContextKind !== 'workspace'
  ) {
    return false;
  }
  return isBuiltinPrCommand(params.commands);
}

function daemonErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const body = (err as { body?: unknown }).body;
  if (body && typeof body === 'object') {
    const bodyCode = (body as { code?: unknown }).code;
    if (typeof bodyCode === 'string') return bodyCode;
  }
  const direct = (err as { code?: unknown }).code;
  return typeof direct === 'string' ? direct : undefined;
}

function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Mirrors core `pullRequestViewUrl` + `isValidSessionPrUrl` without importing
 * Node-bound core modules into the browser bundle.
 */
export function canonicalPrUrl(
  raw: string,
): { number: number; url: string } | undefined {
  if (!raw || raw.includes('\\') || hasControlCharacters(raw)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return undefined;
  }
  if (!parsed.host) return undefined;

  const match = PR_URL_PATH.exec(parsed.pathname);
  if (!match) return undefined;
  const [, owner, repo, numStr] = match;
  if (
    !owner ||
    !repo ||
    !numStr ||
    owner === '.' ||
    owner === '..' ||
    repo === '.' ||
    repo === '..'
  ) {
    return undefined;
  }

  // Reject dot-segments, percent-encoded path chars, or case-mismatched /PULL/
  // that `new URL` would normalize or accept before matching.
  const schemeEnd = raw.indexOf('://');
  if (schemeEnd === -1) return undefined;
  const pathStart = raw.indexOf('/', schemeEnd + 3);
  if (pathStart === -1) return undefined;
  const queryOrHash = raw.slice(pathStart).search(/[?#]/);
  const rawPath =
    queryOrHash === -1
      ? raw.slice(pathStart)
      : raw.slice(pathStart, pathStart + queryOrHash);
  const expectedPrefix = `/${owner}/${repo}/pull/${numStr}`;
  if (!rawPath.startsWith(expectedPrefix)) return undefined;
  const tail = rawPath.slice(expectedPrefix.length);
  if (
    tail !== '' &&
    !tail.startsWith('/') &&
    tail !== '.diff' &&
    tail !== '.patch'
  ) {
    return undefined;
  }

  const number = Number(numStr);
  if (!Number.isSafeInteger(number) || number <= 0) return undefined;

  const url = `${parsed.protocol}//${parsed.host}/${owner}/${repo}/pull/${number}`;
  if (url.length > SESSION_PR_URL_MAX_LENGTH) return undefined;
  return { number, url };
}

/**
 * Mirrors core `canonicalSessionPrUrl` for same-PR equality checks.
 */
export function canonicalSessionPrUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`
      .toLowerCase()
      .replace(/\/+$/, '');
  } catch {
    return url.trim();
  }
}

export function parsePrCommandInput(rawArgs: string): ParsedPrCommandInput {
  const trimmed = rawArgs.trim();
  if (!trimmed) return { kind: 'list' };

  if (BARE_PR_NUMBER_PATTERN.test(trimmed)) {
    return { kind: 'number', number: Number(trimmed) };
  }

  const hashMatch = HASH_PR_NUMBER_PATTERN.exec(trimmed);
  if (hashMatch?.[1]) {
    const number = Number(hashMatch[1]);
    if (Number.isSafeInteger(number) && number > 0) {
      return { kind: 'number', number };
    }
    return { kind: 'invalid' };
  }

  if (/^https?:\/\//i.test(trimmed)) {
    const canonical = canonicalPrUrl(trimmed);
    if (canonical) {
      return { kind: 'url', number: canonical.number, url: canonical.url };
    }
  }

  return { kind: 'invalid' };
}

function formatPrListMessage(
  prs: ReadonlyArray<DaemonSessionPrInfo>,
  t: DirectPrTranslator,
): string {
  const usage = t('prCommand.usage');
  if (prs.length === 0) {
    return `${t('prCommand.noneBound')}\n${usage}`;
  }
  const list = prs
    .map((entry) =>
      entry.state ? `#${entry.number} (${entry.state})` : `#${entry.number}`,
    )
    .join(', ');
  return `${t('prCommand.boundList', { list })}\n${usage}`;
}

export async function executeDirectPrCommand(
  params: DirectPrCommandParams,
): Promise<DirectPrCommandResult> {
  const {
    rawArgs,
    sessionId,
    clientId,
    workspaceCwd,
    worktreePath,
    client,
    capabilities,
    t,
  } = params;

  const parsed = parsePrCommandInput(rawArgs);

  if (parsed.kind === 'list') {
    try {
      const status = await client.sessionStatus(sessionId, clientId);
      return { message: formatPrListMessage(status.prs ?? [], t) };
    } catch {
      return {
        message: `${t('prCommand.readFailed')}\n${t('prCommand.usage')}`,
      };
    }
  }

  if (parsed.kind === 'invalid') {
    return { message: t('prCommand.invalidRef') };
  }

  const status = await client
    .sessionStatus(sessionId, clientId)
    .catch(() => undefined);
  const beforePrs = status?.prs;
  const effectiveWorktreePath = worktreePath ?? status?.worktree?.path;

  const features = capabilities?.features ?? [];
  const supportsResolve = features.includes('workspace_github_pr_resolve');
  const supportsPrList = features.includes('workspace_github_prs');

  let binding: {
    number: number;
    url: string;
    state?: 'open' | 'merged' | 'closed';
  };

  if (supportsResolve) {
    const ref = parsed.kind === 'url' ? parsed.url : String(parsed.number);
    try {
      const resolved = await client
        .workspaceByCwd(workspaceCwd)
        .workspaceGitHubResolvePullRequest(
          ref,
          effectiveWorktreePath,
          effectiveWorktreePath ? sessionId : undefined,
        );
      if (resolved.status === 'pr') {
        binding = {
          number: resolved.number,
          url: resolved.url,
          state: resolved.state,
        };
      } else if (parsed.kind === 'url') {
        binding = { number: parsed.number, url: parsed.url };
      } else if (resolved.reason === 'failed') {
        return {
          message: t('prCommand.resolveFailed', { number: parsed.number }),
        };
      } else {
        return { message: t('prCommand.ghUnavailable') };
      }
    } catch {
      if (parsed.kind === 'url') {
        binding = { number: parsed.number, url: parsed.url };
      } else {
        return {
          message: t('prCommand.resolveFailed', { number: parsed.number }),
        };
      }
    }
  } else if (parsed.kind === 'url') {
    binding = { number: parsed.number, url: parsed.url };
  } else if (supportsPrList) {
    try {
      const list = await client
        .workspaceByCwd(workspaceCwd)
        .workspaceGitHubPullRequests();
      const matched = list.pullRequests.find(
        (entry) => entry.number === parsed.number,
      );
      const matchedCanonical = matched
        ? canonicalPrUrl(matched.url)
        : undefined;
      if (!matched || !matchedCanonical) {
        return {
          message: t('prCommand.resolveFailed', { number: parsed.number }),
        };
      }
      const lowerState = matched.state?.toLowerCase();
      binding = {
        number: matchedCanonical.number,
        url: matchedCanonical.url,
        ...(lowerState === 'open' ||
        lowerState === 'merged' ||
        lowerState === 'closed'
          ? { state: lowerState }
          : {}),
      };
    } catch (err) {
      const code = daemonErrorCode(err);
      return {
        message:
          code === 'github_cli_unavailable'
            ? t('prCommand.ghUnavailable')
            : t('prCommand.resolveFailed', { number: parsed.number }),
      };
    }
  } else {
    return {
      message: t('prCommand.resolveFailed', { number: parsed.number }),
    };
  }

  try {
    // Address the captured sessionId explicitly instead of reading the active
    // session ref, so switching sessions while `gh` runs cannot mutate another
    // session. Use the workspace-qualified route when supported and fall back
    // to the owner-resolved route on older daemons.
    const supportsWorkspaceQualified = features.includes(
      'workspace_qualified_rest_core',
    );
    const updated = supportsWorkspaceQualified
      ? await client
          .workspaceByCwd(workspaceCwd)
          .updateSessionMetadata(sessionId, { pr: binding }, clientId)
      : await client.updateSessionMetadata(
          sessionId,
          { pr: binding },
          clientId,
        );
    const targetCanonical = canonicalSessionPrUrl(binding.url);
    const wasAlreadyBound =
      beforePrs?.some(
        (existing) =>
          existing.number === binding.number &&
          canonicalSessionPrUrl(existing.url) === targetCanonical,
      ) === true;
    return {
      message: wasAlreadyBound
        ? t('prCommand.alreadyBound', {
            number: binding.number,
            url: binding.url,
          })
        : t('prCommand.bound', {
            number: binding.number,
            url: binding.url,
          }),
      boundPrs: updated.prs,
    };
  } catch (err) {
    const detail =
      err instanceof Error && err.message.trim() ? err.message.trim() : '';
    return {
      message: detail
        ? t('prCommand.bindFailedWithMessage', {
            number: binding.number,
            message: detail,
          })
        : t('prCommand.bindFailed', { number: binding.number }),
    };
  }
}
