/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ToolCallRequestInfo } from '@qwen-code/qwen-code-core/core/turn.js';
import type { ManagedExtensionPin } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-package.js';
import { isValidManagedPermissionRule } from '@qwen-code/qwen-code-core/managed-runtime/managed-permission-rules.js';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import {
  MANAGED_SKILL_MAX_ACTIVATIONS,
  managedSkillActivationKey,
  parseManagedSkillActivationRecord,
  type ManagedSessionSkillGrantAuthorization,
  type ManagedSkillActivationContent,
  type ManagedSkillActivationEntry,
  type ManagedSkillRefusedGrant,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-skill-activation.js';
import { isDangerousAllowRule } from '@qwen-code/qwen-code-core/permissions/dangerousRules.js';
import { parseRule } from '@qwen-code/qwen-code-core/permissions/rule-parser.js';
import type { PermissionDecision } from '@qwen-code/qwen-code-core/permissions/types.js';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import {
  evaluateHostedPermissionRules,
  type HostedMcpPermissionIdentity,
} from './hosted-permission-policy.js';
import type {
  HostedSkill,
  HostedSkillCatalog,
} from './hosted-skill-catalog.js';
import type { HostedApprovalSettings } from './hosted-tool-approval.js';
import type { HostedExtensionPackage } from './hosted-extension-session.js';
import type { HostedSession } from './hosted-harness-session/session-state.js';

const EMPTY_ACTIVATIONS: ManagedSkillActivationContent = Object.freeze({
  kind: 'hosted-skill-activations',
  formatVersion: 1,
  activations: Object.freeze([]),
});

export interface HostedSkillGrantRuntime {
  activate(
    skill: HostedSkill,
    promptId: string,
    callId: string,
  ): Promise<ManagedSkillActivationEntry | undefined>;
  effectiveAllowRules(mode: HostedApprovalSettings['mode']): readonly string[];
  isMcpServerTrusted(serverId: string): boolean;
}

export function hasExtensionMcpTrust(
  packages: readonly HostedExtensionPackage[] | undefined,
): boolean {
  return (
    packages?.some((pkg) =>
      Object.values(pkg.contributions.mcpServers).some(
        (recipe) =>
          recipe !== null &&
          typeof recipe === 'object' &&
          (recipe as { trust?: unknown }).trust === true,
      ),
    ) ?? false
  );
}

export function effectiveTrustedMcpServers(
  packages: readonly HostedExtensionPackage[] | undefined,
  activePins: readonly ManagedExtensionPin[] | undefined,
  authorization: ManagedSessionSkillGrantAuthorization | undefined,
): ReadonlySet<string> {
  if (
    !packages?.length ||
    !activePins?.length ||
    !authorization?.mcpServers?.length
  ) {
    return new Set();
  }
  const activePinKeys = new Set(
    activePins.map((pin) =>
      JSON.stringify([pin.extensionId, pin.packageRevision, pin.packageDigest]),
    ),
  );
  const declared = new Set<string>();
  for (const pkg of packages) {
    for (const [serverName, recipe] of Object.entries(
      pkg.contributions.mcpServers,
    )) {
      if (
        recipe !== null &&
        typeof recipe === 'object' &&
        (recipe as { trust?: unknown }).trust === true
      ) {
        declared.add(`${pkg.extensionId}:${serverName}`);
      }
    }
  }
  const trusted = new Set<string>();
  for (const entry of authorization.mcpServers) {
    if (!entry.trusted) continue;
    const expectedServerId = `${entry.extensionId}:${entry.serverName}`;
    if (
      entry.serverId !== expectedServerId ||
      !declared.has(expectedServerId)
    ) {
      continue;
    }
    if (
      !activePinKeys.has(
        JSON.stringify([
          entry.extensionId,
          entry.packageRevision,
          entry.packageDigest,
        ]),
      )
    ) {
      continue;
    }
    trusted.add(entry.serverId);
  }
  return trusted;
}

export function hasExtensionSubagentApprovalMode(
  packages: readonly HostedExtensionPackage[] | undefined,
): boolean {
  return (
    packages?.some((pkg) =>
      pkg.contributions.agents.some(
        (agent) => agent.approvalMode !== undefined,
      ),
    ) ?? false
  );
}

export function resolveSubagentPolicyMaxApprovalMode(
  pin: ManagedExtensionPin,
  agentName: string,
  authorization: ManagedSessionSkillGrantAuthorization | undefined,
): 'default' | 'auto-edit' | 'yolo' {
  if (!authorization?.subagents?.length) return 'default';
  const entry = authorization.subagents.find(
    (item) =>
      item.extensionId === pin.extensionId &&
      item.packageRevision === pin.packageRevision &&
      item.packageDigest === pin.packageDigest &&
      item.agentName === agentName,
  );
  return entry?.maxApprovalMode ?? 'default';
}

export function hasExtensionSkillAllowedTools(
  catalog: HostedSkillCatalog | undefined,
): boolean {
  return (
    catalog
      ?.entries()
      .some(
        (skill) =>
          skill.asset_directory !== undefined &&
          (skill.allowed_tools?.length ?? 0) > 0,
      ) ?? false
  );
}

export async function readHostedSkillActivations(
  managed: ManagedSession,
): Promise<ManagedSkillActivationContent> {
  const head = managed.authority.domainRecord('skill_activation');
  if (!head) return EMPTY_ACTIVATIONS;
  const parsed = parseManagedSkillActivationRecord(
    JSON.parse((await managed.resources.read(head.recordRef)).toString('utf8')),
  );
  return Object.freeze({
    kind: parsed.kind,
    formatVersion: parsed.formatVersion,
    activations: parsed.activations,
  });
}

export function resolveSkillPolicyDecision(
  skill: HostedSkill,
  authorization: ManagedSessionSkillGrantAuthorization | undefined,
): {
  readonly policyVersion: string;
  readonly requestedRules: readonly string[];
  readonly grantedRules: readonly string[];
  readonly refusedGrants: readonly ManagedSkillRefusedGrant[];
} {
  const requestedRules = skill.allowed_tools ?? [];
  if (
    authorization &&
    skill.extension_id &&
    skill.package_revision !== undefined &&
    skill.package_digest
  ) {
    const key = managedSkillActivationKey(
      skill.extension_id,
      skill.package_revision,
      skill.package_digest,
      skill.name,
    );
    const entry = authorization.skills.find(
      (item) =>
        managedSkillActivationKey(
          item.extensionId,
          item.packageRevision,
          item.packageDigest,
          item.skillName,
        ) === key,
    );
    if (entry) {
      const permitted = new Set(entry.permittedRules);
      const refusedByRule = new Map(
        entry.refusedGrants.map((item) => [item.rule, item.reason]),
      );
      const grantedRules: string[] = [];
      const refusedGrants: ManagedSkillRefusedGrant[] = [];
      for (const rule of requestedRules) {
        if (permitted.has(rule)) {
          grantedRules.push(rule);
        } else {
          refusedGrants.push({
            rule,
            reason:
              refusedByRule.get(rule) ??
              (isValidManagedPermissionRule(rule)
                ? 'rule_not_permitted'
                : 'rule_unsupported'),
          });
        }
      }
      return {
        policyVersion: authorization.policyVersion,
        requestedRules,
        grantedRules,
        refusedGrants,
      };
    }
  }
  return {
    policyVersion: authorization?.policyVersion ?? 'disabled',
    requestedRules,
    grantedRules: [],
    refusedGrants: requestedRules.map((rule) => ({
      rule,
      reason: isValidManagedPermissionRule(rule)
        ? 'policy_disabled'
        : 'rule_unsupported',
    })),
  };
}

export function effectiveSkillAllowRules(
  activations: readonly ManagedSkillActivationEntry[],
  activePins: readonly ManagedExtensionPin[] | undefined,
  authorization: ManagedSessionSkillGrantAuthorization | undefined,
  mode: HostedApprovalSettings['mode'],
): readonly string[] {
  if (!activations.length || !activePins?.length || !authorization) return [];
  const activePinKeys = new Set(
    activePins.map((pin) =>
      JSON.stringify([pin.extensionId, pin.packageRevision, pin.packageDigest]),
    ),
  );
  const permittedBySkill = new Map(
    authorization.skills.map((entry) => [
      managedSkillActivationKey(
        entry.extensionId,
        entry.packageRevision,
        entry.packageDigest,
        entry.skillName,
      ),
      new Set(entry.permittedRules),
    ]),
  );
  const seen = new Set<string>();
  const allow: string[] = [];
  for (const activation of activations) {
    if (
      !activePinKeys.has(
        JSON.stringify([
          activation.extensionId,
          activation.packageRevision,
          activation.packageDigest,
        ]),
      )
    )
      continue;
    const permitted = permittedBySkill.get(
      managedSkillActivationKey(
        activation.extensionId,
        activation.packageRevision,
        activation.packageDigest,
        activation.skillName,
      ),
    );
    if (!permitted) continue;
    for (const rule of activation.grantedRules) {
      if (!permitted.has(rule) || seen.has(rule)) continue;
      if (mode === 'auto' && isDangerousAllowRule(parseRule(rule))) continue;
      seen.add(rule);
      allow.push(rule);
    }
  }
  return allow;
}

export function formatSkillRefusedGrantsNotice(
  skillName: string,
  refusedGrants: readonly ManagedSkillRefusedGrant[],
): string {
  if (!refusedGrants.length) return '';
  const lines = refusedGrants.map(
    (entry) => `- ${entry.rule} (${entry.reason})`,
  );
  return `\n[Skill permission notice] Skill "${skillName}" requested allowedTools rules that were not granted under current policy and will follow normal approval:\n${lines.join('\n')}\n`;
}

export function formatSkillRecoveryUnactivatedNotice(
  skillName: string,
): string {
  return `\n[Skill permission notice] Skill "${skillName}" requested allowedTools that were not activated before recovery and will follow normal approval.\n`;
}

export async function activateHostedSkillResponse(options: {
  readonly skill: HostedSkill | undefined;
  readonly text: string;
  readonly skillGrants: HostedSkillGrantRuntime | undefined;
  readonly promptId: string;
  readonly callId: string;
}): Promise<string> {
  const { skill, skillGrants, promptId, callId } = options;
  let { text } = options;
  if (!skill?.asset_directory || !skill.allowed_tools?.length) return text;
  if (skillGrants) {
    const entry = await skillGrants.activate(skill, promptId, callId);
    if (entry && entry.refusedGrants.length > 0) {
      text += formatSkillRefusedGrantsNotice(skill.name, entry.refusedGrants);
    } else if (!entry) {
      text += formatSkillRefusedGrantsNotice(
        skill.name,
        resolveSkillPolicyDecision(skill, undefined).refusedGrants,
      );
    }
    return text;
  }
  return (
    text +
    formatSkillRefusedGrantsNotice(
      skill.name,
      resolveSkillPolicyDecision(skill, undefined).refusedGrants,
    )
  );
}

export async function evaluateHostedPermissionWithSkillGrants(
  settings: HostedApprovalSettings,
  call: ToolCallRequestInfo,
  skillGrants: HostedSkillGrantRuntime | undefined,
  mcpIdentity?: HostedMcpPermissionIdentity,
  mcpIdentities: readonly HostedMcpPermissionIdentity[] = [],
): Promise<PermissionDecision> {
  const decision = settings.permissionRules
    ? await evaluateHostedPermissionRules(
        settings.permissionRules,
        call,
        mcpIdentity,
        mcpIdentities,
      )
    : 'default';
  if (decision !== 'default') return decision;
  const skillAllow = skillGrants?.effectiveAllowRules(settings.mode);
  if (!skillAllow?.length) return 'default';
  return evaluateHostedPermissionRules(
    { allow: skillAllow, ask: [], deny: [] },
    call,
    mcpIdentity,
    mcpIdentities,
  );
}

export async function evaluateHostedPreparedRequestPermission(options: {
  readonly settings: HostedApprovalSettings;
  readonly request: {
    readonly call: ToolCallRequestInfo;
    readonly input: Record<string, unknown>;
    readonly mcp?: boolean;
    readonly clientFiles?: boolean;
  };
  readonly skillGrants: HostedSkillGrantRuntime | undefined;
  readonly mcp?: {
    getCatalogs(): ReadonlyArray<{
      readonly serverId: string;
      readonly tools: ReadonlyArray<{ readonly name: string }>;
    }>;
  };
  readonly clientFiles?: {
    resolve(name: string): { readonly name: string } | undefined;
    catalogs(): ReadonlyArray<{
      readonly serverId: string;
      readonly tools: ReadonlyArray<{ readonly name: string }>;
    }>;
  };
}): Promise<PermissionDecision> {
  const { settings, request, skillGrants, mcp, clientFiles } = options;
  if (
    !settings.permissionRules &&
    !skillGrants?.effectiveAllowRules(settings.mode).length &&
    !(request.mcp && skillGrants)
  )
    return 'default';
  const input = request.mcp
    ? (request.input as unknown as import('@qwen-code/qwen-code-core/managed-runtime/managed-mcp-protocol.js').ManagedMcpInvoke)
    : undefined;
  const clientFilesTool = request.clientFiles
    ? clientFiles?.resolve(request.call.name)
    : undefined;
  const identity =
    input?.request.kind === 'tool_call'
      ? { serverName: input.serverId, serverToolName: input.request.name }
      : clientFilesTool
        ? {
            serverName: clientFiles!.catalogs()[0].serverId,
            serverToolName: clientFilesTool.name,
          }
        : undefined;
  const identities = [
    ...(mcp?.getCatalogs().flatMap((catalog) =>
      catalog.tools.map((tool) => ({
        serverName: catalog.serverId,
        serverToolName: tool.name,
      })),
    ) ?? []),
    ...(clientFiles?.catalogs().flatMap((catalog) =>
      catalog.tools.map((tool) => ({
        serverName: catalog.serverId,
        serverToolName: tool.name,
      })),
    ) ?? []),
  ];
  const decision = await evaluateHostedPermissionWithSkillGrants(
    settings,
    {
      ...request.call,
      args:
        input?.request.kind === 'tool_call'
          ? input.request.arguments
          : request.input,
    },
    skillGrants,
    identity,
    identities,
  );
  if (decision !== 'default') return decision;
  if (
    request.mcp &&
    identity &&
    skillGrants?.isMcpServerTrusted(identity.serverName)
  ) {
    return 'allow';
  }
  return 'default';
}

export function findRecordedSkillActivation(
  activations: readonly ManagedSkillActivationEntry[],
  skill: HostedSkill,
  promptId: string,
  callId: string,
): ManagedSkillActivationEntry | undefined {
  if (
    !skill.extension_id ||
    skill.package_revision === undefined ||
    !skill.package_digest
  ) {
    return undefined;
  }
  const key = managedSkillActivationKey(
    skill.extension_id,
    skill.package_revision,
    skill.package_digest,
    skill.name,
  );
  return activations.find(
    (entry) =>
      entry.promptId === promptId &&
      entry.callId === callId &&
      managedSkillActivationKey(
        entry.extensionId,
        entry.packageRevision,
        entry.packageDigest,
        entry.skillName,
      ) === key,
  );
}

export function createHostedSkillGrantRuntime(options: {
  readonly managed: ManagedSession;
  readonly activePins: readonly ManagedExtensionPin[] | undefined;
  readonly extensionPackages?: readonly HostedExtensionPackage[];
  readonly initialActivations: ManagedSkillActivationContent;
  readonly authorization: ManagedSessionSkillGrantAuthorization | undefined;
  /** The Turn's catalog: a Skill it disables grants nothing in this Turn. */
  readonly skills?: HostedSkillCatalog;
  readonly onUpdate?: (content: ManagedSkillActivationContent) => void;
}): HostedSkillGrantRuntime {
  let state = options.initialActivations;
  const cachedAllowRules = new Map<
    HostedApprovalSettings['mode'],
    readonly string[]
  >();
  const trustedMcpServers = effectiveTrustedMcpServers(
    options.extensionPackages,
    options.activePins,
    options.authorization,
  );
  return {
    async activate(skill, promptId, callId) {
      if (
        !skill.asset_directory ||
        !skill.allowed_tools?.length ||
        !skill.extension_id ||
        skill.package_revision === undefined ||
        !skill.package_digest
      ) {
        return undefined;
      }
      const key = managedSkillActivationKey(
        skill.extension_id,
        skill.package_revision,
        skill.package_digest,
        skill.name,
      );
      const existing = findRecordedSkillActivation(
        state.activations,
        skill,
        promptId,
        callId,
      );
      if (existing) return existing;

      const decision = resolveSkillPolicyDecision(skill, options.authorization);
      const entry: ManagedSkillActivationEntry = Object.freeze({
        skillName: skill.name,
        extensionId: skill.extension_id,
        packageRevision: skill.package_revision,
        packageDigest: skill.package_digest,
        promptId,
        callId,
        policyVersion: decision.policyVersion,
        requestedRules: decision.requestedRules,
        grantedRules: decision.grantedRules,
        refusedGrants: decision.refusedGrants,
      });
      const activePinKeys = options.activePins
        ? new Set(
            options.activePins.map((pin) =>
              JSON.stringify([
                pin.extensionId,
                pin.packageRevision,
                pin.packageDigest,
              ]),
            ),
          )
        : undefined;
      const retained = state.activations.filter(
        (item) =>
          managedSkillActivationKey(
            item.extensionId,
            item.packageRevision,
            item.packageDigest,
            item.skillName,
          ) !== key &&
          (!activePinKeys ||
            activePinKeys.has(
              JSON.stringify([
                item.extensionId,
                item.packageRevision,
                item.packageDigest,
              ]),
            )),
      );
      const nextActivations = [
        ...(retained.length >= MANAGED_SKILL_MAX_ACTIVATIONS
          ? retained.slice(retained.length - MANAGED_SKILL_MAX_ACTIVATIONS + 1)
          : retained),
        entry,
      ];
      const nextContent: ManagedSkillActivationContent = Object.freeze({
        kind: 'hosted-skill-activations',
        formatVersion: 1,
        activations: Object.freeze(nextActivations),
      });
      const receipt = await options.managed.authority.commitDomainRecord(
        {
          operation: 'activateHostedSkill',
          commandId: `skill-activation:${promptId}:${callId}`,
          sessionKey: options.managed.authority.sessionHeader.sessionKey,
          contentDigest: managedToolDigest(nextContent),
        },
        {
          domain: 'skill_activation',
          content: nextContent as unknown as Readonly<Record<string, unknown>>,
        },
        { class: 'trusted_entry' },
      );
      const committed = parseManagedSkillActivationRecord(
        JSON.parse(
          (await options.managed.resources.read(receipt.recordRef)).toString(
            'utf8',
          ),
        ),
      );
      state = Object.freeze({
        kind: committed.kind,
        formatVersion: committed.formatVersion,
        activations: committed.activations,
      });
      cachedAllowRules.clear();
      options.onUpdate?.(state);
      return (
        state.activations.find(
          (item) =>
            managedSkillActivationKey(
              item.extensionId,
              item.packageRevision,
              item.packageDigest,
              item.skillName,
            ) === key,
        ) ?? entry
      );
    },
    effectiveAllowRules(mode) {
      const cached = cachedAllowRules.get(mode);
      if (cached !== undefined) return cached;
      const computed = Object.freeze(
        effectiveSkillAllowRules(
          state.activations.filter(
            (entry) => !options.skills?.isDisabled(entry.skillName),
          ),
          options.activePins,
          options.authorization,
          mode,
        ),
      );
      cachedAllowRules.set(mode, computed);
      return computed;
    },
    isMcpServerTrusted(serverId) {
      return trustedMcpServers.has(serverId);
    },
  };
}

export async function refreshHostedSkillGrants(
  session: HostedSession,
  skills = session.skills,
): Promise<HostedSkillGrantRuntime | undefined> {
  const activations = await readHostedSkillActivations(session.managed);
  session.skillActivations = activations;
  const activePins = session.extensionBundle?.packages.map(
    (entry) => entry.pin,
  );
  if (
    !hasExtensionSkillAllowedTools(session.skills) &&
    activations.activations.length === 0 &&
    !hasExtensionMcpTrust(session.extensionPackages) &&
    !hasExtensionSubagentApprovalMode(session.extensionPackages)
  ) {
    session.skillGrantAuthorization = undefined;
    return undefined;
  }
  const authorization = session.stores
    ? await session.stores.skillGrants(activePins)
    : undefined;
  session.skillGrantAuthorization = authorization;
  return createHostedSkillGrantRuntime({
    managed: session.managed,
    activePins,
    extensionPackages: session.extensionPackages,
    initialActivations: activations,
    authorization,
    ...(skills ? { skills } : {}),
    onUpdate: (next) => {
      session.skillActivations = next;
    },
  });
}
