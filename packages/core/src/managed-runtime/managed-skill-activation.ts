/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  assertManagedSessionDurableRef,
  managedSessionDomainCarriesRecord,
  ManagedSessionRecordError,
  validateManagedReaderFacingRecord,
  type ManagedSessionDurableRef,
  type ManagedSessionJsonValue,
} from './managed-session-records.js';
import { isValidManagedPermissionRule } from './managed-permission-rules.js';

export const MANAGED_SKILL_GRANT_REFUSAL_REASONS = [
  'policy_disabled',
  'publisher_unauthorized',
  'rule_unsupported',
  'dangerous_rule_refused',
  'rule_not_permitted',
] as const;

export type ManagedSkillGrantRefusalReason =
  (typeof MANAGED_SKILL_GRANT_REFUSAL_REASONS)[number];

export interface ManagedSkillRefusedGrant {
  readonly rule: string;
  readonly reason: ManagedSkillGrantRefusalReason;
}

export interface ManagedSkillActivationEntry {
  readonly skillName: string;
  readonly extensionId: string;
  readonly packageRevision: number;
  readonly packageDigest: string;
  readonly promptId: string;
  readonly callId: string;
  readonly policyVersion: string;
  readonly requestedRules: readonly string[];
  readonly grantedRules: readonly string[];
  readonly refusedGrants: readonly ManagedSkillRefusedGrant[];
}

export interface ManagedSkillActivationContent {
  readonly kind: 'hosted-skill-activations';
  readonly formatVersion: 1;
  readonly activations: readonly ManagedSkillActivationEntry[];
}

export interface ManagedSkillActivationRecord
  extends ManagedSkillActivationContent {
  readonly operationId: string;
  readonly revision: number;
  readonly previousRecordRef: ManagedSessionDurableRef | null;
}

export interface ManagedSessionSkillGrantEntry {
  readonly skillName: string;
  readonly extensionId: string;
  readonly packageRevision: number;
  readonly packageDigest: string;
  readonly permittedRules: readonly string[];
  readonly refusedGrants: readonly ManagedSkillRefusedGrant[];
}

export const MANAGED_MCP_TRUST_REFUSAL_REASONS = [
  'policy_disabled',
  'publisher_unauthorized',
  'server_not_permitted',
] as const;

export type ManagedMcpTrustRefusalReason =
  (typeof MANAGED_MCP_TRUST_REFUSAL_REASONS)[number];

export interface ManagedSessionMcpTrustEntry {
  readonly serverId: string;
  readonly serverName: string;
  readonly extensionId: string;
  readonly packageRevision: number;
  readonly packageDigest: string;
  readonly trusted: boolean;
  readonly refusedReason: ManagedMcpTrustRefusalReason | null;
}

export interface ManagedSessionSubagentApprovalEntry {
  readonly agentName: string;
  readonly extensionId: string;
  readonly packageRevision: number;
  readonly packageDigest: string;
  readonly maxApprovalMode: 'default' | 'auto-edit' | 'yolo';
}

export interface ManagedSessionSkillGrantAuthorization {
  readonly policyVersion: string;
  readonly skills: readonly ManagedSessionSkillGrantEntry[];
  readonly mcpServers?: readonly ManagedSessionMcpTrustEntry[];
  readonly subagents?: readonly ManagedSessionSubagentApprovalEntry[];
}

const REASONS = new Set<string>(MANAGED_SKILL_GRANT_REFUSAL_REASONS);
const MCP_TRUST_REASONS = new Set<string>(MANAGED_MCP_TRUST_REFUSAL_REASONS);
const CHILD_MODES = new Set<string>(['default', 'auto-edit', 'yolo']);
const EXTENSION_ID = /^[A-Za-z0-9._:-]{1,128}$/u;
const DIGEST = /^[a-f0-9]{64}$/u;
export const MANAGED_SKILL_MAX_ACTIVATIONS = 256;
export const MAX_SKILL_AUTHORIZATION_ENTRIES = 1024;
export const MAX_MCP_TRUST_AUTHORIZATION_ENTRIES = 512;
export const MAX_SUBAGENT_AUTHORIZATION_ENTRIES = 2048;
const MAX_RULES = 32;
const MAX_SKILL_NAME_BYTES = 257;
const MAX_MCP_SERVER_ID_BYTES = 257;
const MAX_SUBAGENT_NAME_BYTES = 257;
const encoder = new TextEncoder();

export function managedSkillActivationKey(
  extensionId: string,
  packageRevision: number,
  packageDigest: string,
  skillName: string,
): string {
  return JSON.stringify([
    extensionId,
    packageRevision,
    packageDigest,
    skillName,
  ]);
}

function invalid(label: string): never {
  throw new ManagedSessionRecordError(`Invalid Managed ${label}.`);
}

function asObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    invalid(label);
  return value as Record<string, unknown>;
}

function checkKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  label: string,
): void {
  if (
    Object.keys(value).length !== required.length ||
    required.some((key) => !Object.hasOwn(value, key))
  )
    invalid(label);
}

function boundedText(value: unknown, maxBytes: number): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    !/\p{Cc}/u.test(value) &&
    encoder.encode(value).length <= maxBytes
  );
}

function ruleText(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value === value.trim() &&
    !/\p{Cc}/u.test(value) &&
    encoder.encode(value).length <= 512
  );
}

function parseRuleList(
  value: unknown,
  label: string,
  portableOnly: boolean,
): readonly string[] {
  if (!Array.isArray(value) || value.length > MAX_RULES) invalid(label);
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (
      !ruleText(item) ||
      (portableOnly && !isValidManagedPermissionRule(item)) ||
      seen.has(item)
    )
      invalid(label);
    seen.add(item);
    result.push(item);
  }
  return Object.freeze(result);
}

function parseRefusedGrants(
  value: unknown,
  label: string,
): readonly ManagedSkillRefusedGrant[] {
  if (!Array.isArray(value) || value.length > MAX_RULES) invalid(label);
  const seen = new Set<string>();
  const result: ManagedSkillRefusedGrant[] = [];
  for (const item of value) {
    const entry = asObject(item, label);
    checkKeys(entry, ['rule', 'reason'], label);
    if (
      !ruleText(entry['rule']) ||
      typeof entry['reason'] !== 'string' ||
      !REASONS.has(entry['reason']) ||
      seen.has(entry['rule'])
    )
      invalid(label);
    seen.add(entry['rule']);
    result.push(
      Object.freeze({
        rule: entry['rule'],
        reason: entry['reason'] as ManagedSkillGrantRefusalReason,
      }),
    );
  }
  return Object.freeze(result);
}

function parseActivationEntry(value: unknown): ManagedSkillActivationEntry {
  const entry = asObject(value, 'skill activation entry');
  checkKeys(
    entry,
    [
      'skillName',
      'extensionId',
      'packageRevision',
      'packageDigest',
      'promptId',
      'callId',
      'policyVersion',
      'requestedRules',
      'grantedRules',
      'refusedGrants',
    ],
    'skill activation entry',
  );
  if (
    !boundedText(entry['skillName'], MAX_SKILL_NAME_BYTES) ||
    typeof entry['extensionId'] !== 'string' ||
    !EXTENSION_ID.test(entry['extensionId']) ||
    typeof entry['packageRevision'] !== 'number' ||
    !Number.isSafeInteger(entry['packageRevision']) ||
    entry['packageRevision'] < 1 ||
    typeof entry['packageDigest'] !== 'string' ||
    !DIGEST.test(entry['packageDigest']) ||
    !boundedText(entry['promptId'], 128) ||
    !boundedText(entry['callId'], 256) ||
    !boundedText(entry['policyVersion'], 512)
  )
    invalid('skill activation entry');
  const requestedRules = parseRuleList(
    entry['requestedRules'],
    'skill activation requestedRules',
    false,
  );
  const grantedRules = parseRuleList(
    entry['grantedRules'],
    'skill activation grantedRules',
    true,
  );
  const refusedGrants = parseRefusedGrants(
    entry['refusedGrants'],
    'skill activation refusedGrants',
  );
  return Object.freeze({
    skillName: entry['skillName'],
    extensionId: entry['extensionId'],
    packageRevision: entry['packageRevision'],
    packageDigest: entry['packageDigest'],
    promptId: entry['promptId'],
    callId: entry['callId'],
    policyVersion: entry['policyVersion'],
    requestedRules,
    grantedRules,
    refusedGrants,
  });
}

export function parseManagedSkillActivationContent(
  value: unknown,
): ManagedSkillActivationContent {
  const content = asObject(value, 'skill activation content');
  checkKeys(
    content,
    ['kind', 'formatVersion', 'activations'],
    'skill activation content',
  );
  if (
    content['kind'] !== 'hosted-skill-activations' ||
    content['formatVersion'] !== 1 ||
    !Array.isArray(content['activations']) ||
    content['activations'].length > MANAGED_SKILL_MAX_ACTIVATIONS
  )
    invalid('skill activation content');
  const activations = content['activations'].map(parseActivationEntry);
  const keys = new Set<string>();
  for (const item of activations) {
    const key = managedSkillActivationKey(
      item.extensionId,
      item.packageRevision,
      item.packageDigest,
      item.skillName,
    );
    if (keys.has(key)) invalid('duplicate skill activation entry');
    keys.add(key);
  }
  return Object.freeze({
    kind: 'hosted-skill-activations',
    formatVersion: 1,
    activations: Object.freeze(activations),
  });
}

export function parseManagedSkillActivationRecord(
  value: unknown,
): ManagedSkillActivationRecord {
  const record = asObject(value, 'skill activation record');
  const { operationId, revision, previousRecordRef, ...content } = record;
  if (
    !boundedText(operationId, 256) ||
    typeof revision !== 'number' ||
    !Number.isSafeInteger(revision) ||
    revision < 1
  )
    invalid('skill activation record');
  let previous: ManagedSessionDurableRef | null = null;
  if (previousRecordRef !== null) {
    previous = assertManagedSessionDurableRef(
      previousRecordRef as ManagedSessionJsonValue,
      'previous skill activation record',
    );
    if (
      previous.kind !== 'managed-skill_activation' ||
      previous.schemaVersion !== 1
    )
      invalid('previous skill activation record');
  }
  const parsed = parseManagedSkillActivationContent(content);
  return Object.freeze({
    ...parsed,
    operationId,
    revision,
    previousRecordRef: previous,
  });
}

export function assertManagedSessionDomainRecordContent(
  domain: string,
  content: Record<string, unknown>,
  sessionId: string,
): void {
  if (managedSessionDomainCarriesRecord(domain)) {
    const validated = validateManagedReaderFacingRecord(
      content['record'],
      sessionId,
    );
    if ('error' in validated) {
      throw new ManagedSessionRecordError(
        `${domain} record contains an invalid reader-facing record: ${validated.error}`,
      );
    }
  }
  if (domain === 'skill_activation') {
    parseManagedSkillActivationContent(content);
  }
}

export function parseManagedSessionSkillGrantAuthorization(
  value: unknown,
): ManagedSessionSkillGrantAuthorization {
  const body = asObject(value, 'skill grant authorization');
  const keys = Object.keys(body);
  if (
    !Object.hasOwn(body, 'policyVersion') ||
    !Object.hasOwn(body, 'skills') ||
    keys.some(
      (key) =>
        key !== 'policyVersion' &&
        key !== 'skills' &&
        key !== 'mcpServers' &&
        key !== 'subagents',
    )
  )
    invalid('skill grant authorization');
  if (
    !boundedText(body['policyVersion'], 512) ||
    !Array.isArray(body['skills']) ||
    body['skills'].length > MAX_SKILL_AUTHORIZATION_ENTRIES
  )
    invalid('skill grant authorization');
  const seen = new Set<string>();
  const skills = body['skills'].map((item): ManagedSessionSkillGrantEntry => {
    const entry = asObject(item, 'skill grant authorization entry');
    checkKeys(
      entry,
      [
        'skillName',
        'extensionId',
        'packageRevision',
        'packageDigest',
        'permittedRules',
        'refusedGrants',
      ],
      'skill grant authorization entry',
    );
    if (
      !boundedText(entry['skillName'], MAX_SKILL_NAME_BYTES) ||
      typeof entry['extensionId'] !== 'string' ||
      !EXTENSION_ID.test(entry['extensionId']) ||
      typeof entry['packageRevision'] !== 'number' ||
      !Number.isSafeInteger(entry['packageRevision']) ||
      entry['packageRevision'] < 1 ||
      typeof entry['packageDigest'] !== 'string' ||
      !DIGEST.test(entry['packageDigest'])
    )
      invalid('skill grant authorization entry');
    const key = managedSkillActivationKey(
      entry['extensionId'],
      entry['packageRevision'],
      entry['packageDigest'],
      entry['skillName'],
    );
    if (seen.has(key)) invalid('duplicate skill grant authorization entry');
    seen.add(key);
    return Object.freeze({
      skillName: entry['skillName'],
      extensionId: entry['extensionId'],
      packageRevision: entry['packageRevision'],
      packageDigest: entry['packageDigest'],
      permittedRules: parseRuleList(
        entry['permittedRules'],
        'skill grant permittedRules',
        true,
      ),
      refusedGrants: parseRefusedGrants(
        entry['refusedGrants'],
        'skill grant refusedGrants',
      ),
    });
  });
  let mcpServers: readonly ManagedSessionMcpTrustEntry[] | undefined;
  if (body['mcpServers'] !== undefined) {
    if (
      !Array.isArray(body['mcpServers']) ||
      body['mcpServers'].length > MAX_MCP_TRUST_AUTHORIZATION_ENTRIES
    )
      invalid('mcp trust authorization');
    const seenServers = new Set<string>();
    mcpServers = Object.freeze(
      body['mcpServers'].map((item): ManagedSessionMcpTrustEntry => {
        const entry = asObject(item, 'mcp trust authorization entry');
        checkKeys(
          entry,
          [
            'serverId',
            'serverName',
            'extensionId',
            'packageRevision',
            'packageDigest',
            'trusted',
            'refusedReason',
          ],
          'mcp trust authorization entry',
        );
        if (
          !boundedText(entry['serverId'], MAX_MCP_SERVER_ID_BYTES) ||
          !boundedText(entry['serverName'], 128) ||
          typeof entry['extensionId'] !== 'string' ||
          !EXTENSION_ID.test(entry['extensionId']) ||
          typeof entry['packageRevision'] !== 'number' ||
          !Number.isSafeInteger(entry['packageRevision']) ||
          entry['packageRevision'] < 1 ||
          typeof entry['packageDigest'] !== 'string' ||
          !DIGEST.test(entry['packageDigest']) ||
          typeof entry['trusted'] !== 'boolean'
        )
          invalid('mcp trust authorization entry');
        const reason = entry['refusedReason'];
        if (
          (entry['trusted'] && reason !== null) ||
          (!entry['trusted'] &&
            (typeof reason !== 'string' || !MCP_TRUST_REASONS.has(reason)))
        )
          invalid('mcp trust authorization entry');
        if (seenServers.has(entry['serverId']))
          invalid('duplicate mcp trust authorization entry');
        seenServers.add(entry['serverId']);
        return Object.freeze({
          serverId: entry['serverId'],
          serverName: entry['serverName'],
          extensionId: entry['extensionId'],
          packageRevision: entry['packageRevision'],
          packageDigest: entry['packageDigest'],
          trusted: entry['trusted'],
          refusedReason: reason as ManagedMcpTrustRefusalReason | null,
        });
      }),
    );
  }
  let subagents: readonly ManagedSessionSubagentApprovalEntry[] | undefined;
  if (body['subagents'] !== undefined) {
    if (
      !Array.isArray(body['subagents']) ||
      body['subagents'].length > MAX_SUBAGENT_AUTHORIZATION_ENTRIES
    )
      invalid('subagent approval authorization');
    const seenAgents = new Set<string>();
    subagents = Object.freeze(
      body['subagents'].map((item): ManagedSessionSubagentApprovalEntry => {
        const entry = asObject(item, 'subagent approval authorization entry');
        checkKeys(
          entry,
          [
            'agentName',
            'extensionId',
            'packageRevision',
            'packageDigest',
            'maxApprovalMode',
          ],
          'subagent approval authorization entry',
        );
        if (
          !boundedText(entry['agentName'], MAX_SUBAGENT_NAME_BYTES) ||
          typeof entry['extensionId'] !== 'string' ||
          !EXTENSION_ID.test(entry['extensionId']) ||
          typeof entry['packageRevision'] !== 'number' ||
          !Number.isSafeInteger(entry['packageRevision']) ||
          entry['packageRevision'] < 1 ||
          typeof entry['packageDigest'] !== 'string' ||
          !DIGEST.test(entry['packageDigest']) ||
          typeof entry['maxApprovalMode'] !== 'string' ||
          !CHILD_MODES.has(entry['maxApprovalMode'])
        )
          invalid('subagent approval authorization entry');
        const key = managedSkillActivationKey(
          entry['extensionId'],
          entry['packageRevision'],
          entry['packageDigest'],
          entry['agentName'],
        );
        if (seenAgents.has(key))
          invalid('duplicate subagent approval authorization entry');
        seenAgents.add(key);
        return Object.freeze({
          agentName: entry['agentName'],
          extensionId: entry['extensionId'],
          packageRevision: entry['packageRevision'],
          packageDigest: entry['packageDigest'],
          maxApprovalMode: entry['maxApprovalMode'] as
            | 'default'
            | 'auto-edit'
            | 'yolo',
        });
      }),
    );
  }
  return Object.freeze({
    policyVersion: body['policyVersion'],
    skills: Object.freeze(skills),
    ...(mcpServers !== undefined ? { mcpServers } : {}),
    ...(subagents !== undefined ? { subagents } : {}),
  });
}
