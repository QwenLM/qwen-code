/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createContext, useContext } from 'react';

export const OPEN_PR_PANEL_EVENT = 'qwen:open-pr-panel';

export type PrPanelSection = 'summary' | 'changes' | 'guide';

export interface ParsedGitHubPrLink {
  host: string;
  owner: string;
  repo: string;
  /** 'owner/repo' for github.com, or 'host/owner/repo' for GHES hosts */
  repoSlug: string;
  number: number;
  section: PrPanelSection;
  fragment?: string;
  url: string;
  href: string;
}

export interface OpenPrPanelRequest {
  prNumber: number;
  prUrl: string;
  repo?: string;
  title?: string;
  prState?: 'open' | 'draft' | 'merged' | 'closed';
  section?: PrPanelSection;
  fragment?: string;
  workspaceCwd?: string;
}

export type PrLinkOpener = (request: OpenPrPanelRequest) => boolean;

export type PrChatInserter = (text: string) => void;

const SLUG_SEGMENT_RE = /^[A-Za-z0-9_.-]+$/;
const PR_NUMBER_RE = /^[1-9]\d{0,9}$/;
const SAFE_FRAGMENT_RE =
  /^(?:issuecomment-\d+|discussion_r\d+|pullrequestreview-\d+)$/;
const LEGACY_REVIEW_COMMENT_FRAGMENT_RE = /^r(\d+)$/;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isValidSlugSegment(segment: string): boolean {
  return segment !== '.' && segment !== '..' && SLUG_SEGMENT_RE.test(segment);
}

export function parseGitHubPrUrl(href: string): ParsedGitHubPrLink | null {
  const trimmed = href.trim();
  if (!trimmed || hasControlChars(trimmed)) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  if (parsed.username || parsed.password) {
    return null;
  }

  const host = parsed.host.toLowerCase();
  if (!host) return null;

  const pathname = parsed.pathname.endsWith('/')
    ? parsed.pathname.slice(0, -1)
    : parsed.pathname;
  const segments = pathname.split('/');
  if (segments.length !== 5 && segments.length !== 6) {
    return null;
  }

  const [, owner, repo, resource, numberStr, subpage] = segments;
  const lowerResource = resource?.toLowerCase();
  const lowerSubpage = subpage?.toLowerCase();
  if (
    lowerResource !== 'pull' ||
    !owner ||
    !repo ||
    !numberStr ||
    !isValidSlugSegment(owner) ||
    !isValidSlugSegment(repo) ||
    !PR_NUMBER_RE.test(numberStr)
  ) {
    return null;
  }

  let section: PrPanelSection;
  if (lowerSubpage === undefined || lowerSubpage === 'commits') {
    section = 'summary';
  } else if (lowerSubpage === 'files') {
    section = 'changes';
  } else {
    return null;
  }

  const number = Number(numberStr);
  if (!Number.isSafeInteger(number)) return null;

  // Always carry the host: a hostless slug resolves against the workspace
  // remote, so a github.com link opened in a GHES checkout would otherwise
  // show the enterprise repo's same-numbered PR.
  const repoSlug = `${host}/${owner}/${repo}`;
  const url = `https://${host}/${owner}/${repo}/pull/${number}`;

  const rawFragment = parsed.hash.startsWith('#') ? parsed.hash.slice(1) : '';
  const legacyFragment = LEGACY_REVIEW_COMMENT_FRAGMENT_RE.exec(rawFragment);
  const fragment = legacyFragment
    ? `discussion_r${legacyFragment[1]}`
    : SAFE_FRAGMENT_RE.test(rawFragment)
      ? rawFragment
      : undefined;

  return {
    host,
    owner,
    repo,
    repoSlug,
    number,
    section,
    ...(fragment ? { fragment } : {}),
    url,
    href: trimmed,
  };
}

export const PrLinkOpenerContext = createContext<PrLinkOpener | null>(null);

export function usePrLinkOpener(): PrLinkOpener | null {
  return useContext(PrLinkOpenerContext);
}

export function openPrPanel(request: OpenPrPanelRequest): void {
  window.dispatchEvent(
    new CustomEvent(OPEN_PR_PANEL_EVENT, { detail: request }),
  );
}

export const PrChatInsertContext = createContext<PrChatInserter | null>(null);

export function usePrChatInserter(): PrChatInserter | null {
  return useContext(PrChatInsertContext);
}

export function shouldInterceptPrLinkClick(
  event: Pick<
    MouseEvent,
    | 'defaultPrevented'
    | 'button'
    | 'metaKey'
    | 'ctrlKey'
    | 'shiftKey'
    | 'altKey'
  >,
): boolean {
  return (
    !event.defaultPrevented &&
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  );
}
