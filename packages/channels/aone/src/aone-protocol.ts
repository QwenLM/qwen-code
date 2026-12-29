/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { normalizeTriggerPrefixes } from './trigger.js';

/**
 * Shared Aone channel constants, path validation, prompt metadata rendering,
 * and inbound text shaping. Zero dependency on ChannelBase so both the Legacy
 * AoneChannel and the managed Aone adapter use one protocol definition.
 */

/** One `a1 events repo --type comments` entry (the fields we read). */
export interface AoneCommentEvent {
  id: number;
  createdAt?: string;
  author?: string;
  user?: { name?: string; username?: string };
  note?: { id?: number; note?: string; noteable_type?: string };
  mergeRequest?: { id?: number; iid?: number };
  projectDetail?: { path_with_namespace?: string };
}

export interface AonePromptView {
  title: string;
  url: string;
}

export const AONE_PAGE_SIZE = 100;
/**
 * a1 caps --page at 100; a full page 100 is beyond the addressable window.
 * The walk pages to the tail (or the cursor) so the oldest slice never
 * crosses an unfetched gap; only this hard stop throws.
 */
export const AONE_MAX_PAGES = 100;
/**
 * Each repo's slice in a poll dispatches at most this many (oldest) events;
 * the remainder drains on later polls. Universal, not overflow-only: a
 * 101–999 event backlog must not dispatch unbounded agent turns in one poll
 * while a 1001 backlog caps at 100 (monotonic protection).
 */
export const AONE_DISPATCH_BUDGET = AONE_PAGE_SIZE;

export const DEFAULT_AONE_PROMPT_TEMPLATE =
  'Aone CR %repo% !%mr_id% (iid %mr_iid%) | author: %author% | comment: %comment_id%';

/**
 * The events window the adapter passes explicitly: today − 3 days → today,
 * matching the documented default. a1 0.2.51 REJECTS omitted dates
 * ("--since and --until are required and must be used together") even
 * though the FAQ describes auto-completion — probed 2026-11-16. Dates are
 * local-calendar (the platform's examples use local `date +%Y-%m-%d`), not
 * UTC slices, which shift a day near midnight in non-UTC timezones.
 */
export const AONE_EVENTS_WINDOW_DAYS = 3;

/** Aone repo paths may carry nested groups (group/subgroup/project). */
export const REPO_PATH_RE = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/;

export function localAoneDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function normalizeRepos(raw: unknown, channelName: string): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(
      `repos for channel ${channelName} must be a non-empty array of Aone repository paths (e.g. ["middleware/tddl5"]).`,
    );
  }
  const repos = raw.map((entry) => {
    if (typeof entry !== 'string') {
      throw new Error(
        `repos entries for channel ${channelName} must be strings.`,
      );
    }
    const repo = entry.trim().toLowerCase();
    if (!REPO_PATH_RE.test(repo)) {
      throw new Error(
        `repos entries for channel ${channelName} must be group/project repository paths: ${entry}`,
      );
    }
    return repo;
  });
  return [...new Set(repos)];
}

/**
 * Shared validation for the management descriptor and connect(): one
 * source of truth so the UI and the runtime cannot drift (GitHub
 * validateRepoFilterConfig pattern).
 */
export function validateAoneConfig(
  config: Readonly<Record<string, unknown>>,
  channelName: string,
): string | undefined {
  try {
    normalizeRepos(config['repos'], channelName);
    normalizeTriggerPrefixes(config['triggerPrefixes'], channelName);
    if (
      config['promptTemplate'] !== undefined &&
      typeof config['promptTemplate'] !== 'string'
    ) {
      throw new Error(
        `promptTemplate for channel ${channelName} must be a string.`,
      );
    }
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  return undefined;
}

export function renderAonePromptTemplate(
  template: string,
  vars: Readonly<Record<string, string>>,
): string {
  return template.replace(/%%|%(\w+)%/g, (match, key: string) => {
    if (match === '%%') return '%';
    return vars[key] ?? match;
  });
}

export interface RenderAonePromptMetadataInput {
  readonly template: string;
  readonly repo: string;
  readonly mrId: number;
  readonly mrIid?: number | string | null;
  readonly author: string;
  readonly commentId: string | number;
  /**
   * Lazy MR view reader for `%title%`/`%url%`. The caller owns the per-poll
   * cache (including negative caching) so N events on one MR cost one call.
   */
  readonly readView?: (repo: string, mrId: number) => Promise<AonePromptView>;
  readonly onViewError?: (error: unknown) => void;
}

export async function renderAonePromptMetadata(
  input: RenderAonePromptMetadataInput,
): Promise<string> {
  const vars: Record<string, string> = {
    repo: input.repo,
    mr_id: String(input.mrId),
    mr_iid: String(input.mrIid ?? ''),
    author: input.author,
    comment_id: String(input.commentId),
  };
  if (input.template.includes('%title%') || input.template.includes('%url%')) {
    let view: AonePromptView = { title: '', url: '' };
    if (input.readView) {
      try {
        view = await input.readView(input.repo, input.mrId);
      } catch (error) {
        input.onViewError?.(error);
        view = { title: '', url: '' };
      }
    }
    vars['title'] = view.title;
    vars['url'] = view.url;
  }
  return renderAonePromptTemplate(input.template, vars);
}

export function formatAoneInboundText(metadata: string, text: string): string {
  return metadata.length > 0 ? `${metadata}\n\n${text}` : text;
}
