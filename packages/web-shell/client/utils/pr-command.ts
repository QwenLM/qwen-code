/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonCapabilities,
  DaemonClient,
  DaemonSessionPrInfo,
  DaemonTranscriptStore,
} from '@qwen-code/sdk/daemon';
import type { DaemonCommandInfo } from '../daemon/session/types';
import { beginLocalCommand, finishLocalCommand } from './message-deletion';
import { randomUUID } from './random-uuid';

export const BARE_PR_NUMBER_PATTERN = /^[1-9]\d{0,8}$/;
const HASH_PR_NUMBER_PATTERN = /^#([1-9]\d*)$/;
const PR_URL_PATH =
  /^\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?:\/|\.diff$|\.patch$|$)/;
const SESSION_PR_URL_MAX_LENGTH = 2048;

export type ParsedPrCommandInput =
  | { kind: 'list' }
  | { kind: 'number'; number: number }
  | { kind: 'url'; number: number; url: string }
  | { kind: 'unbind-number'; number: number }
  | { kind: 'unbind-url'; number: number; url: string }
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
 * Returns true only on positive evidence that `/pr` is active as the built-in
 * command (so both custom command shadowing and `slashCommands.disabled: ["pr"]`
 * bypass the direct fast path).
 */
export function isBuiltinPrCommand(
  commands?: ReadonlyArray<Pick<DaemonCommandInfo, 'name' | 'source'>>,
): boolean {
  const match = commands?.find((command) => command.name === 'pr');
  return match?.source === 'builtin-command';
}

/**
 * Shared gate for both main chat (`App.tsx`) and split/side-task panes
 * (`ChatPane.tsx`). Only workspace sessions with an unshadowed built-in `/pr`
 * take the direct control-plane fast path; standalone and Live sessions fall
 * through to the existing daemon prompt path.
 */
export function canRunDirectPrCommand(params: {
  rawArgs?: string;
  sessionContextKind?: string;
  workspaceCwd?: string;
  commands?: ReadonlyArray<Pick<DaemonCommandInfo, 'name' | 'source'>>;
}): boolean {
  if (!params.workspaceCwd || /^\s*depends(?:\s|$)/.test(params.rawArgs ?? ''))
    return false;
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
 * Single browser-safe mirror of core `pullRequestViewUrl` + `isValidSessionPrUrl`
 * (core's module pulls `node:fs` into the client bundle). Shared by `/pr` and
 * `BindSessionPrDialog`.
 */
export function canonicalPrUrl(
  raw: string,
): { number: number; url: string } | undefined {
  if (!raw || hasControlCharacters(raw)) return undefined;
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
  const number = match ? Number(match[3]) : Number.NaN;
  if (!match || !Number.isSafeInteger(number) || number < 1) return undefined;
  const [, owner, repo] = match;
  if (!owner || !repo) return undefined;

  const url = `${parsed.protocol}//${parsed.host}/${owner}/${repo}/pull/${number}`;
  if (url.length > SESSION_PR_URL_MAX_LENGTH) return undefined;
  return { number, url };
}

/**
 * Same-PR equality key, by the rule of core `canonicalSessionPrUrl`: host
 * and path case, trailing slashes, the query and the fragment never change
 * which PR a URL names. A URL the parser refuses is keyed by the same rule,
 * and surrounding whitespace is ignored as the parser ignores it. Core's
 * fallback keeps such a URL's query, fragment and whitespace.
 */
export function canonicalSessionPrUrl(url: string): string {
  if (typeof url !== 'string') return '';
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`
      .toLowerCase()
      .replace(/\/+$/, '');
  } catch {
    return url
      .trim()
      .toLowerCase()
      .replace(/[?#].*$/, '')
      .replace(/\/+$/, '');
  }
}

/**
 * Dependency binding identity: matches core `canonicalDependencyBindingUrl`
 * across host case, http vs https, and `/files`/`.diff`/`.patch` spellings.
 */
export function canonicalDependencyBindingUrl(url: string): string | undefined {
  if (typeof url !== 'string') return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
    return undefined;
  const match =
    /^\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d*)(?:\/|\.(?:diff|patch)$|$)/i.exec(
      parsed.pathname,
    );
  if (!match) return undefined;
  return `https://${parsed.host}/${match[1]}/${match[2]}/pull/${match[3]}`.toLowerCase();
}

export function canonicalSessionPrBindingUrl(url: string): string {
  const key = canonicalDependencyBindingUrl(url) ?? canonicalSessionPrUrl(url);
  return key.replace(/^(https?:\/\/)www\.github\.com(?=\/|$)/, '$1github.com');
}

function parseSinglePrRef(
  raw: string,
):
  | { kind: 'number'; number: number }
  | { kind: 'url'; number: number; url: string }
  | null {
  if (/\s/.test(raw)) return null;
  if (BARE_PR_NUMBER_PATTERN.test(raw)) {
    return { kind: 'number', number: Number(raw) };
  }

  const hashMatch = HASH_PR_NUMBER_PATTERN.exec(raw);
  if (hashMatch?.[1]) {
    const number = Number(hashMatch[1]);
    if (Number.isSafeInteger(number) && number > 0) {
      return { kind: 'number', number };
    }
    return null;
  }

  if (/^https?:\/\//i.test(raw)) {
    const canonical = canonicalPrUrl(raw);
    if (canonical) {
      return { kind: 'url', number: canonical.number, url: canonical.url };
    }
  }

  return null;
}

function extractUnbindArg(trimmed: string): string | undefined {
  if (trimmed.startsWith('~')) {
    return trimmed.slice(1).trim();
  }
  const verbMatch = /^(?:unbind|remove)(?:\s+(.*))?$/is.exec(trimmed);
  if (verbMatch) {
    return (verbMatch[1] ?? '').trim();
  }
  return undefined;
}

export function parsePrCommandInput(rawArgs: string): ParsedPrCommandInput {
  const trimmed = rawArgs.trim();
  if (!trimmed) return { kind: 'list' };

  const unbindArg = extractUnbindArg(trimmed);
  if (unbindArg !== undefined) {
    if (!unbindArg || unbindArg.startsWith('~')) return { kind: 'invalid' };
    const ref = parseSinglePrRef(unbindArg);
    if (!ref) return { kind: 'invalid' };
    return ref.kind === 'url'
      ? { kind: 'unbind-url', number: ref.number, url: ref.url }
      : { kind: 'unbind-number', number: ref.number };
  }

  return parseSinglePrRef(trimmed) ?? { kind: 'invalid' };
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
    .map((entry) => {
      const label = entry.state
        ? `#${entry.number} (${entry.state})`
        : `#${entry.number}`;
      const upstream = entry.dependsOnPrs?.[0];
      return upstream ? `${label} ${entry.url} → ${upstream.url}` : label;
    })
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
      if (status.prsUnreadable) {
        return {
          message: `${t('prCommand.readFailed')}\n${t('prCommand.usage')}`,
        };
      }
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

  const features = capabilities?.features ?? [];
  const supportsWorkspaceQualified = features.includes(
    'workspace_qualified_rest_core',
  );

  if (parsed.kind === 'unbind-number' || parsed.kind === 'unbind-url') {
    if (!features.includes('session_pr_unbind')) {
      return { message: t('prCommand.unbindUnsupported') };
    }
    const targetCanonical =
      parsed.kind === 'unbind-url'
        ? canonicalSessionPrBindingUrl(parsed.url)
        : undefined;
    const matchesTarget = (entry: DaemonSessionPrInfo): boolean =>
      entry.number === parsed.number &&
      (targetCanonical === undefined ||
        canonicalSessionPrBindingUrl(entry.url) === targetCanonical);
    const unbindPr =
      parsed.kind === 'unbind-url'
        ? { number: parsed.number, url: parsed.url }
        : { number: parsed.number };
    const runUnbind = (request: { number: number; url?: string }) =>
      supportsWorkspaceQualified
        ? client
            .workspaceByCwd(workspaceCwd)
            .updateSessionMetadata(sessionId, { unbindPr: request }, clientId)
        : client.updateSessionMetadata(
            sessionId,
            { unbindPr: request },
            clientId,
          );
    try {
      // Do not gate on `GET /session/:id/status`: live bridge `prs` can lag
      // out-of-band sidecar bindings (`gh pr create`, child CLI `/pr`). Let
      // the metadata PATCH perform the authoritative sidecar removal and
      // report the removed PR via `unboundPr`.
      let updated = await runUnbind(unbindPr);
      if (
        parsed.kind === 'unbind-url' &&
        Array.isArray(updated.prs) &&
        targetCanonical !== undefined
      ) {
        const equivalent = updated.prs.find(
          (entry) =>
            entry.number === parsed.number &&
            canonicalSessionPrBindingUrl(entry.url) === targetCanonical &&
            entry.url !== parsed.url,
        );
        if (equivalent) {
          updated = await runUnbind({
            number: parsed.number,
            url: equivalent.url,
          });
        }
      }
      if (!Array.isArray(updated.prs) || updated.prs.some(matchesTarget)) {
        return {
          message: t('prCommand.unbindFailed', { number: parsed.number }),
        };
      }
      if (updated.unboundPr) {
        return {
          message: t('prCommand.unbound', {
            number: updated.unboundPr.number,
            url: updated.unboundPr.url,
          }),
          boundPrs: updated.prs,
        };
      }
      const boundSameNumber =
        parsed.kind === 'unbind-url'
          ? updated.prs.find((entry) => entry.number === parsed.number)
          : undefined;
      if (boundSameNumber) {
        return {
          message: t('prCommand.urlMismatch', {
            number: parsed.number,
            url: boundSameNumber.url,
          }),
        };
      }
      return { message: t('prCommand.notBound', { number: parsed.number }) };
    } catch (err) {
      const detail =
        err instanceof Error && err.message.trim() ? err.message.trim() : '';
      return {
        message: detail
          ? t('prCommand.unbindFailedWithMessage', {
              number: parsed.number,
              message: detail,
            })
          : t('prCommand.unbindFailed', { number: parsed.number }),
      };
    }
  }

  const status = await client
    .sessionStatus(sessionId, clientId)
    .catch(() => undefined);
  // Explicit `/pr <number | url>` proceeds even when `status?.prsUnreadable`
  // is set, matching CLI `/pr` and `BindSessionPrDialog` so a corrupt sidecar
  // can be recovered instead of deadlocking. Real non-ENOENT I/O errors still
  // fail inside `upsertSessionPr` on the metadata PATCH route.
  const beforePrs = status?.prs;
  const effectiveWorktreePath = worktreePath ?? status?.worktree?.path;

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

  let knownPrs = beforePrs;
  const bindingCanonical = canonicalSessionPrBindingUrl(binding.url);
  const hasSameBinding = (
    prs: readonly DaemonSessionPrInfo[] | undefined,
  ): boolean =>
    prs?.some(
      (existing) =>
        existing.number === binding.number &&
        canonicalSessionPrBindingUrl(existing.url) === bindingCanonical,
    ) === true;
  if (
    !hasSameBinding(knownPrs) &&
    typeof client.listWorkspaceSessionsPage === 'function'
  ) {
    try {
      const seenCursors = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; page < 10; page += 1) {
        const result = await client.listWorkspaceSessionsPage(workspaceCwd, {
          pageSize: 100,
          ...(cursor !== undefined ? { cursor } : {}),
        });
        const found = result?.sessions?.find(
          (session) => session?.sessionId === sessionId,
        );
        if (found) {
          if (Array.isArray(found.prs) && found.prs.length > 0) {
            knownPrs = [...(knownPrs ?? []), ...found.prs];
          }
          break;
        }
        const nextCursor = result?.nextCursor;
        if (!nextCursor || seenCursors.has(nextCursor)) break;
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }
    } catch {
      // Live status was unavailable; proceed with the resolved binding.
    }
  }
  try {
    // Address the captured sessionId explicitly instead of reading the active
    // session ref, so switching sessions while `gh` runs cannot mutate another
    // session. Use the workspace-qualified route when supported and fall back
    // to the owner-resolved route on older daemons.
    const existingSame = knownPrs?.find(
      (existing) =>
        existing.number === binding.number &&
        canonicalSessionPrBindingUrl(existing.url) === bindingCanonical,
    );
    const requestBinding = existingSame
      ? { ...binding, url: existingSame.url }
      : binding;
    const updated = supportsWorkspaceQualified
      ? await client
          .workspaceByCwd(workspaceCwd)
          .updateSessionMetadata(sessionId, { pr: requestBinding }, clientId)
      : await client.updateSessionMetadata(
          sessionId,
          { pr: requestBinding },
          clientId,
        );
    const wasAlreadyBound = existingSame !== undefined;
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

export interface DispatchDirectPrCommandParams extends DirectPrCommandParams {
  inputText: string;
  echoInput: boolean;
  store: DaemonTranscriptStore;
  isOwnerCurrent: () => boolean;
  onBoundPrs?: () => void;
  dispatchStatus: (message: string, localCommandId: string) => void;
}

/**
 * Shared local-command lifecycle wrapper for App and ChatPane: marks the
 * command pending, optionally echoes the user input when idle, settles
 * explicitly before dispatching the inline status block, and guarantees
 * settlement in `.finally` even on owner switch or unexpected rejection.
 */
export function dispatchDirectPrCommand(
  params: DispatchDirectPrCommandParams,
): Promise<void> {
  const {
    inputText,
    echoInput,
    store,
    isOwnerCurrent,
    onBoundPrs,
    dispatchStatus,
    ...executeParams
  } = params;
  const localCommandId = `local-command:echo:${randomUUID()}`;
  beginLocalCommand(store, localCommandId);
  if (echoInput) {
    store.appendLocalUserMessage(inputText, undefined, {
      source: 'local_command',
      localCommandId,
    });
  }
  let settled = false;
  const settleLocalCommand = () => {
    if (settled) return;
    settled = true;
    finishLocalCommand(store, localCommandId);
  };
  return executeDirectPrCommand(executeParams)
    .then((result) => {
      if (result.boundPrs) {
        onBoundPrs?.();
      }
      if (!isOwnerCurrent()) return;
      settleLocalCommand();
      dispatchStatus(result.message, localCommandId);
    })
    .finally(() => {
      settleLocalCommand();
    });
}
