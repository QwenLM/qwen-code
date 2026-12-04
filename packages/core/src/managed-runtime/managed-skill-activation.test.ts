/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { TOOL_NAME_ALIASES } from '../permissions/rule-parser.js';
import {
  managedSkillActivationKey,
  parseManagedSessionSkillGrantAuthorization,
  parseManagedSkillActivationContent,
  parseManagedSkillActivationRecord,
} from './managed-skill-activation.js';

const DIGEST = 'a'.repeat(64);

describe('managed-skill-activation', () => {
  it('parses valid activation content and record envelopes', () => {
    const content = parseManagedSkillActivationContent({
      kind: 'hosted-skill-activations',
      formatVersion: 1,
      activations: [
        {
          skillName: 'ops:diag',
          extensionId: 'ops',
          packageRevision: 2,
          packageDigest: DIGEST,
          promptId: 'prompt-1',
          callId: 'call-1',
          policyVersion: 'v1:abc',
          requestedRules: ['Read', 'Bash(git status)', 'Edit(src/**)'],
          grantedRules: ['Read', 'Bash(git status)'],
          refusedGrants: [{ rule: 'Edit(src/**)', reason: 'rule_unsupported' }],
        },
      ],
    });
    expect(content.activations).toHaveLength(1);
    expect(managedSkillActivationKey('ops', 2, DIGEST, 'ops:diag')).toBe(
      JSON.stringify(['ops', 2, DIGEST, 'ops:diag']),
    );

    const record = parseManagedSkillActivationRecord({
      ...content,
      operationId: 'skill-activation:prompt-1:call-1',
      revision: 1,
      previousRecordRef: null,
    });
    expect(record.revision).toBe(1);
    expect(record.previousRecordRef).toBeNull();
  });

  it('rejects non-portable granted rules, duplicate activations, and unknown refusal reasons', () => {
    expect(() =>
      parseManagedSkillActivationContent({
        kind: 'hosted-skill-activations',
        formatVersion: 1,
        activations: [
          {
            skillName: 'ops:diag',
            extensionId: 'ops',
            packageRevision: 1,
            packageDigest: DIGEST,
            promptId: 'p1',
            callId: 'c1',
            policyVersion: 'v1',
            requestedRules: ['Edit(src/**)'],
            grantedRules: ['Edit(src/**)'],
            refusedGrants: [],
          },
        ],
      }),
    ).toThrow('Invalid Managed skill activation grantedRules.');

    const entry = {
      skillName: 'ops:diag',
      extensionId: 'ops',
      packageRevision: 1,
      packageDigest: DIGEST,
      promptId: 'p1',
      callId: 'c1',
      policyVersion: 'v1',
      requestedRules: ['Read'],
      grantedRules: ['Read'],
      refusedGrants: [],
    };
    expect(() =>
      parseManagedSkillActivationContent({
        kind: 'hosted-skill-activations',
        formatVersion: 1,
        activations: [entry, entry],
      }),
    ).toThrow('duplicate skill activation entry');

    expect(() =>
      parseManagedSessionSkillGrantAuthorization({
        policyVersion: 'v1',
        skills: [
          {
            skillName: 'ops:diag',
            extensionId: 'ops',
            packageRevision: 1,
            packageDigest: DIGEST,
            permittedRules: [],
            refusedGrants: [{ rule: 'Read', reason: 'unknown_reason' }],
          },
        ],
      }),
    ).toThrow('Invalid Managed skill grant refusedGrants.');
  });

  it('parses valid session skill grant authorization snapshots', () => {
    const auth = parseManagedSessionSkillGrantAuthorization({
      policyVersion: 'v1:123',
      skills: [
        {
          skillName: 'ops:diag',
          extensionId: 'ops',
          packageRevision: 3,
          packageDigest: DIGEST,
          permittedRules: ['Read', 'Bash(git status)'],
          refusedGrants: [{ rule: 'Bash', reason: 'dangerous_rule_refused' }],
        },
      ],
    });
    expect(auth.policyVersion).toBe('v1:123');
    expect(auth.skills[0]?.permittedRules).toEqual([
      'Read',
      'Bash(git status)',
    ]);

    const withMcp = parseManagedSessionSkillGrantAuthorization({
      policyVersion: 'v1:456',
      skills: [],
      mcpServers: [
        {
          serverId: 'ext_1:browser',
          serverName: 'browser',
          extensionId: 'ext_1',
          packageRevision: 1,
          packageDigest: DIGEST,
          trusted: true,
          refusedReason: null,
        },
        {
          serverId: 'ext_2:docs',
          serverName: 'docs',
          extensionId: 'ext_2',
          packageRevision: 1,
          packageDigest: DIGEST,
          trusted: false,
          refusedReason: 'policy_disabled',
        },
      ],
    });
    expect(withMcp.mcpServers).toHaveLength(2);
    expect(withMcp.mcpServers?.[0]?.trusted).toBe(true);
    expect(withMcp.mcpServers?.[1]?.refusedReason).toBe('policy_disabled');

    const maxExtId = 'e'.repeat(128);
    const maxServerName = 's'.repeat(128);
    const maxBoundary = parseManagedSessionSkillGrantAuthorization({
      policyVersion: 'v1:max',
      skills: [],
      mcpServers: [
        {
          serverId: `${maxExtId}:${maxServerName}`,
          serverName: maxServerName,
          extensionId: maxExtId,
          packageRevision: 1,
          packageDigest: DIGEST,
          trusted: true,
          refusedReason: null,
        },
      ],
    });
    expect(maxBoundary.mcpServers?.[0]?.serverId).toHaveLength(257);

    expect(() =>
      parseManagedSessionSkillGrantAuthorization({
        policyVersion: 'v1:456',
        skills: [],
        mcpServers: [
          {
            serverId: 'ext_1:browser',
            serverName: 'browser',
            extensionId: 'ext_1',
            packageRevision: 1,
            packageDigest: DIGEST,
            trusted: true,
            refusedReason: 'policy_disabled',
          },
        ],
      }),
    ).toThrow('Invalid Managed mcp trust authorization entry.');
    const withSubagents = parseManagedSessionSkillGrantAuthorization({
      policyVersion: 'v1:sub',
      skills: [],
      subagents: [
        {
          agentName: 'sql:reviewer',
          extensionId: 'ext_1',
          packageRevision: 1,
          packageDigest: DIGEST,
          maxApprovalMode: 'auto-edit',
        },
        {
          agentName: `${'e'.repeat(128)}:${'a'.repeat(128)}`,
          extensionId: 'ext_1',
          packageRevision: 1,
          packageDigest: DIGEST,
          maxApprovalMode: 'default',
        },
      ],
    });
    expect(withSubagents.subagents?.[0]?.maxApprovalMode).toBe('auto-edit');
    expect(withSubagents.subagents?.[1]?.agentName).toHaveLength(257);

    const combined = {
      ...auth,
      mcpServers: withMcp.mcpServers,
      subagents: withSubagents.subagents,
    };
    expect(parseManagedSessionSkillGrantAuthorization(combined)).toEqual(
      combined,
    );
  });

  it('keeps Java DefaultManagedExtensionPermissionPolicy TOOL_NAME_ALIASES in sync with Core', () => {
    const policyPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../../managed-agent-server/control-plane/src/main/java/com/alibaba/qwen/code/managedagent/extensions/DefaultManagedExtensionPermissionPolicy.java',
    );
    const source = fs.readFileSync(policyPath, 'utf8');
    const blockMatch = source.match(
      /TOOL_NAME_ALIASES\s*=\s*Map\.ofEntries\(([\s\S]*?)\);/,
    );
    expect(blockMatch).not.toBeNull();
    const javaAliases: Record<string, string> = {};
    for (const match of blockMatch![1]!.matchAll(
      /Map\.entry\("([^"]+)",\s*"([^"]+)"\)/g,
    )) {
      javaAliases[match[1]!] = match[2]!;
    }
    expect(javaAliases).toEqual(TOOL_NAME_ALIASES);
  });
});
