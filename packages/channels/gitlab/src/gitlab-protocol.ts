/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const GITLAB_DEFAULT_BASE_URL = 'https://gitlab.com';
export const GITLAB_API_TIMEOUT_MS = 15_000;
export const GITLAB_THREAD_ID_RE = /^(issue|mr):(\d+)$/;

export const GITLAB_DEFAULT_ACTION_PROMPT_TEMPLATES: Readonly<
  Record<string, string>
> = Object.freeze({
  mentioned:
    'Project: %project% | Author: %author% | Type: %target_type% | IID: %iid% | Title: %title%',
});

/**
 * GitLab REST API v4 HTTP statuses that represent a permanent client-side
 * refusal for note creation or target reads when accompanied by a parseable
 * JSON error body.
 */
export const GITLAB_DEFINITIVE_NOTE_HTTP_STATUSES: ReadonlySet<number> =
  new Set([400, 403, 404, 422]);

export type GitlabTargetType = 'issue' | 'mr';

export interface GitlabParsedThreadId {
  readonly targetType: GitlabTargetType;
  readonly iid: number;
}

export interface GitlabTodo {
  readonly id: number;
  readonly action_name: string;
  readonly target_type: string;
  readonly body: string;
  readonly target_url: string;
  readonly state: string;
  readonly created_at?: string;
  readonly updated_at?: string;
  readonly project?: {
    readonly id?: number;
    readonly path_with_namespace?: string;
    readonly web_url?: string;
  };
  readonly author?: {
    readonly id?: number;
    readonly username?: string;
    readonly name?: string;
  };
  readonly target?: {
    readonly id?: number;
    readonly iid?: number;
    readonly title?: string;
  };
}

export function parseGitlabThreadId(
  threadId: string,
): GitlabParsedThreadId | null {
  const match = GITLAB_THREAD_ID_RE.exec(threadId);
  if (!match) return null;
  const iid = Number(match[2]);
  if (!Number.isSafeInteger(iid) || iid < 1) return null;
  return {
    targetType: match[1] as GitlabTargetType,
    iid,
  };
}

export function resolveGitlabTodoTemplate(
  templates: Readonly<Record<string, string>>,
  actionName: string,
): string | undefined {
  if (
    Object.prototype.hasOwnProperty.call(templates, actionName) &&
    templates[actionName]
  ) {
    return templates[actionName];
  }
  if (
    actionName === 'directly_addressed' &&
    Object.prototype.hasOwnProperty.call(templates, 'mentioned') &&
    templates['mentioned']
  ) {
    return templates['mentioned'];
  }
  return undefined;
}

export function renderGitlabTodoMetadata(
  template: string,
  vars: Readonly<Record<string, string>>,
): string {
  return template.replace(/%%|%(\w+)%/g, (match, key: string) => {
    if (match === '%%') return '%';
    return Object.prototype.hasOwnProperty.call(vars, key) ? vars[key]! : match;
  });
}

export function extractGitlabNoteIdFromUrl(url: string): number | null {
  if (typeof url !== 'string') return null;
  const match = /#note_(\d+)$/.exec(url);
  if (!match) return null;
  const id = Number(match[1]);
  return Number.isSafeInteger(id) && id >= 1 ? id : null;
}

export function normalizeGitlabBaseUrl(raw: string | null | undefined): string {
  if (raw == null) return GITLAB_DEFAULT_BASE_URL;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(raw)) {
    throw new Error('GitLab channel baseUrl contains control characters.');
  }
  const trimmed = raw.trim();
  if (!trimmed) return GITLAB_DEFAULT_BASE_URL;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('GitLab channel baseUrl is not a valid URL.');
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    !parsed.hostname
  ) {
    throw new Error(
      'GitLab channel baseUrl must be an absolute http(s) URL with a host.',
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error(
      'GitLab channel baseUrl must not include embedded credentials.',
    );
  }
  if (parsed.search || parsed.hash) {
    throw new Error(
      'GitLab channel baseUrl must not include a query string or fragment.',
    );
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

export function normalizeGitlabProjectPath(path: string): string {
  return path.trim().toLowerCase();
}

export function isValidGitlabProjectPath(path: string): boolean {
  if (typeof path !== 'string') return false;
  const trimmed = path.trim();
  if (!trimmed || trimmed !== path) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\s?#\\]/.test(trimmed) || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    return false;
  }
  const segments = trimmed.split('/');
  if (segments.length < 2) return false;
  return segments.every(
    (segment) => segment.length > 0 && segment !== '.' && segment !== '..',
  );
}

/**
 * 4xx HTTP statuses other than transient auth/timeout/rate-limit codes
 * (401/407/408/429).
 */
export function isDefinitiveGitlabHttpStatus(status: number): boolean {
  return (
    status >= 400 &&
    status < 500 &&
    status !== 401 &&
    status !== 407 &&
    status !== 408 &&
    status !== 429
  );
}
