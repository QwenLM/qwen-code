/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { array, choice, object, optional, parse } from './inbox-validators.js';

const WORKSPACE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MANAGED_SKILL_SLUG_RE = /^inbox-[a-z0-9]+(?:-[a-z0-9]+)*-[a-f0-9]{12}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const HAS_CONTROL_CHAR_RE = /\p{Cc}/u;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const MAX_SKILL_ITEMS = 2048;
const MAX_DRAFT_ITEMS = 1000;
const MAX_DRAFT_CONTENT_LENGTH = 32 * 1024;

export type DaemonInboxSkillDraftBlockReason =
  | 'evidence_id'
  | 'sensitive_text'
  | 'invalid_content';

export type DaemonInboxManagedSkillDriftStatus =
  | 'clean'
  | 'modified'
  | 'missing_skill'
  | 'extra_files';

export type DaemonInboxManagedSkillSourceStatus =
  | 'in_sync'
  | 'outdated'
  | 'blocked'
  | 'inactive'
  | 'orphaned';

export interface DaemonInboxSkillsQuery {
  workspaceId: string;
}

export interface DaemonInboxSkillInstallRequest {
  workspaceId: string;
  experienceId: string;
  confirmed: true;
  expectedFingerprint?: string;
}

export type DaemonInboxSkillUninstallRequest = {
  workspaceId: string;
  slug: string;
  confirmed: true;
} & (
  | {
      force?: false;
      expectedContentSha256?: string;
      expectedActualSha256?: never;
    }
  | {
      force: true;
      expectedContentSha256: string;
      /** null confirms that SKILL.md was missing at review time. */
      expectedActualSha256: string | null;
    }
);

export interface DaemonInboxSkillDraftSummary {
  experienceId: string;
  slug: string;
  relativePath: string;
  eligible: boolean;
  blockedReason?: DaemonInboxSkillDraftBlockReason;
  fingerprint?: string;
  content?: string;
}

export interface DaemonInboxManagedSkillRecord {
  workspaceId: string;
  experienceId: string;
  slug: string;
  relativePath: string;
  installedAt: number;
  contentSha256: string;
  actualSha256?: string;
  driftStatus: DaemonInboxManagedSkillDriftStatus;
  sourceStatus: DaemonInboxManagedSkillSourceStatus;
  latestFingerprint?: string;
}

export interface DaemonInboxSkillsListResponse {
  workspaceId: string;
  learningEnabled: boolean;
  items: DaemonInboxManagedSkillRecord[];
  drafts: DaemonInboxSkillDraftSummary[];
}

export interface DaemonInboxSkillInstallResponse {
  installed: true;
  skill: DaemonInboxManagedSkillRecord;
}

export interface DaemonInboxSkillUninstallResponse {
  uninstalled: true;
  slug: string;
  workspaceId: string;
}

function expectedRelativePath(slug: string): string {
  return `.qwen/skills/${slug}/SKILL.md`;
}

function createSkillValidators() {
  const workspaceIdCheck = (v: unknown): v is string =>
    typeof v === 'string' && WORKSPACE_ID_RE.test(v);

  const safeId = (v: unknown): v is string =>
    typeof v === 'string' &&
    v.length > 0 &&
    v.length <= 512 &&
    v === v.trim() &&
    v !== '.' &&
    v !== '..' &&
    !HAS_CONTROL_CHAR_RE.test(v) &&
    !LONE_SURROGATE_RE.test(v);

  const managedSlug = (v: unknown): v is string =>
    typeof v === 'string' && v.length <= 64 && MANAGED_SKILL_SLUG_RE.test(v);

  const hex64 = (v: unknown): v is string =>
    typeof v === 'string' && SHA256_HEX_RE.test(v);

  const flag = (v: unknown): v is boolean => typeof v === 'boolean';
  const confirmedTrue = (v: unknown): v is true => v === true;
  const nonNegativeInt = (v: unknown): v is number =>
    typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

  const blockReason = choice<DaemonInboxSkillDraftBlockReason>(
    'evidence_id',
    'sensitive_text',
    'invalid_content',
  );
  const driftStatus = choice<DaemonInboxManagedSkillDriftStatus>(
    'clean',
    'modified',
    'missing_skill',
    'extra_files',
  );
  const sourceStatus = choice<DaemonInboxManagedSkillSourceStatus>(
    'in_sync',
    'outdated',
    'blocked',
    'inactive',
    'orphaned',
  );

  const listQueryShape = object({ workspaceId: workspaceIdCheck });
  const installRequestShape = object({
    workspaceId: workspaceIdCheck,
    experienceId: safeId,
    confirmed: confirmedTrue,
    expectedFingerprint: optional(hex64),
  });
  const uninstallRequestShape = object({
    workspaceId: workspaceIdCheck,
    slug: managedSlug,
    confirmed: confirmedTrue,
    expectedContentSha256: optional(hex64),
    expectedActualSha256: optional(
      (v): v is string | null => v === null || hex64(v),
    ),
    force: optional(flag),
  });

  const draftShape = object({
    experienceId: safeId,
    slug: managedSlug,
    relativePath: (v): v is string => typeof v === 'string',
    eligible: flag,
    blockedReason: optional(blockReason),
    fingerprint: optional(hex64),
    content: optional(
      (v): v is string =>
        typeof v === 'string' &&
        v.length > 0 &&
        v.length <= MAX_DRAFT_CONTENT_LENGTH,
    ),
  });

  const skillRecordShape = object({
    workspaceId: workspaceIdCheck,
    experienceId: safeId,
    slug: managedSlug,
    relativePath: (v): v is string => typeof v === 'string',
    installedAt: nonNegativeInt,
    contentSha256: hex64,
    actualSha256: optional(hex64),
    driftStatus,
    sourceStatus,
    latestFingerprint: optional(hex64),
  });

  const listResponseShape = object({
    workspaceId: workspaceIdCheck,
    learningEnabled: flag,
    items: array(skillRecordShape),
    drafts: array(draftShape),
  });

  const installResponseShape = object({
    installed: confirmedTrue,
    skill: skillRecordShape,
  });

  const uninstallResponseShape = object({
    uninstalled: confirmedTrue,
    slug: managedSlug,
    workspaceId: workspaceIdCheck,
  });

  function isValidDraftSummary(
    value: unknown,
  ): value is DaemonInboxSkillDraftSummary {
    if (!draftShape(value)) return false;
    if (value.relativePath !== expectedRelativePath(value.slug)) return false;
    if (value.eligible) {
      return (
        value.blockedReason === undefined &&
        value.fingerprint !== undefined &&
        value.content !== undefined
      );
    }
    return (
      value.blockedReason !== undefined &&
      value.fingerprint === undefined &&
      value.content === undefined
    );
  }

  function isValidSkillRecord(
    value: unknown,
    expectedWorkspaceId: string,
  ): value is DaemonInboxManagedSkillRecord {
    if (!skillRecordShape(value)) return false;
    if (value.workspaceId !== expectedWorkspaceId) return false;
    if (value.relativePath !== expectedRelativePath(value.slug)) return false;
    if (
      value.driftStatus === 'clean' &&
      value.actualSha256 !== value.contentSha256
    ) {
      return false;
    }
    if (
      value.driftStatus === 'missing_skill' &&
      value.actualSha256 !== undefined
    ) {
      return false;
    }
    if (value.sourceStatus === 'in_sync') {
      return value.latestFingerprint === value.contentSha256;
    }
    if (value.sourceStatus === 'outdated') {
      return (
        value.latestFingerprint !== undefined &&
        value.latestFingerprint !== value.contentSha256
      );
    }
    return value.latestFingerprint === undefined;
  }

  return {
    parseQuery: parse(listQueryShape, 'Invalid Inbox skills query'),
    parseInstallRequest: parse(
      installRequestShape,
      'Invalid Inbox skill install request',
    ),
    parseUninstallRequest: parse(
      (v): v is DaemonInboxSkillUninstallRequest =>
        uninstallRequestShape(v) &&
        (v.force
          ? v.expectedContentSha256 !== undefined &&
            v.expectedActualSha256 !== undefined
          : v.expectedActualSha256 === undefined),
      'Invalid Inbox skill uninstall request',
    ),
    listResponse(expectedWorkspaceId: string) {
      return parse((v): v is DaemonInboxSkillsListResponse => {
        if (!listResponseShape(v)) return false;
        if (v.workspaceId !== expectedWorkspaceId) return false;
        if (
          v.items.length > MAX_SKILL_ITEMS ||
          v.drafts.length > MAX_DRAFT_ITEMS
        ) {
          return false;
        }
        const seenSlugs = new Set<string>();
        for (const item of v.items) {
          if (!isValidSkillRecord(item, expectedWorkspaceId)) return false;
          if (seenSlugs.has(item.slug)) return false;
          seenSlugs.add(item.slug);
        }
        const seenDrafts = new Set<string>();
        for (const draft of v.drafts) {
          if (!isValidDraftSummary(draft)) return false;
          if (seenDrafts.has(draft.experienceId)) return false;
          seenDrafts.add(draft.experienceId);
        }
        return true;
      }, 'Invalid Inbox skills list response');
    },
    installResponse(request: DaemonInboxSkillInstallRequest) {
      return parse((v): v is DaemonInboxSkillInstallResponse => {
        if (!installResponseShape(v)) return false;
        const { skill } = v;
        if (!isValidSkillRecord(skill, request.workspaceId)) return false;
        if (skill.experienceId !== request.experienceId) return false;
        if (skill.driftStatus !== 'clean' || skill.sourceStatus !== 'in_sync') {
          return false;
        }
        if (
          request.expectedFingerprint !== undefined &&
          skill.contentSha256 !== request.expectedFingerprint
        ) {
          return false;
        }
        return true;
      }, 'Invalid Inbox skill install response');
    },
    uninstallResponse(request: DaemonInboxSkillUninstallRequest) {
      return parse(
        (v): v is DaemonInboxSkillUninstallResponse =>
          uninstallResponseShape(v) &&
          v.slug === request.slug &&
          v.workspaceId === request.workspaceId,
        'Invalid Inbox skill uninstall response',
      );
    },
  };
}

type SkillValidators = ReturnType<typeof createSkillValidators>;
let cachedSkillValidators: SkillValidators | undefined;

export function inboxSkillValidators(): SkillValidators {
  return (cachedSkillValidators ??= createSkillValidators());
}
