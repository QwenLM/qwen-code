/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Part } from '@google/genai';
import { resolveManagedSubagentApprovalMode } from '@qwen-code/qwen-code-core/extension/managed-package.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import type { ManagedSessionSkillGrantAuthorization } from '@qwen-code/qwen-code-core/managed-runtime/managed-skill-activation.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HostedSkillCatalog,
  type HostedSkill,
} from './hosted-skill-catalog.js';
import {
  createHostedSkillGrantRuntime,
  effectiveSkillAllowRules,
  effectiveTrustedMcpServers,
  findRecordedSkillActivation,
  formatSkillRefusedGrantsNotice,
  hasExtensionMcpTrust,
  hasExtensionSubagentApprovalMode,
  readHostedSkillActivations,
  refreshHostedSkillGrants,
  resolveSubagentPolicyMaxApprovalMode,
} from './hosted-skill-grants.js';
import type { HostedSession } from './hosted-harness-session/session-state.js';
import type { HostedExtensionPackage } from './hosted-extension-session.js';
import type { HostedMcpSession } from './hosted-mcp-session.js';
import {
  HOSTED_TOOL_APPROVAL_POLICY,
  HostedApprovalWaiters,
  resolveHostedAction,
} from './hosted-tool-approval.js';
import { HostedWorkspaceToolTurn } from './hosted-workspace-tool-turn.js';

const DIGEST_V1 = 'a'.repeat(64);
const DIGEST_V2 = 'b'.repeat(64);
const WORKSPACE_CAPABILITY_DIGEST = `sha256:${'c'.repeat(64)}`;

const broker = vi.hoisted(() => ({
  capabilityDigest: `sha256:${'c'.repeat(64)}`,
  authorizeLifecycle: vi.fn(),
  workspaceContext: vi.fn(),
  readWorkspaceContext: vi.fn(),
  fileHistory: vi.fn(),
  warm: vi.fn(),
  resolveCapabilities: vi.fn(),
  acquire: vi.fn(),
  prepare: vi.fn(),
  prepareV3: vi.fn(),
  execute: vi.fn(),
  executeV3: vi.fn(),
  acknowledgeV3: vi.fn(),
  cancel: vi.fn(),
  release: vi.fn(),
  releaseMount: vi.fn(),
  registerPublisher: vi.fn(),
  acknowledge: vi.fn(),
  backgroundProcessStatus: vi.fn(),
  status: vi.fn(),
  monitorControl: vi.fn(),
  toolMeasurements: vi.fn(),
  releaseToolMeasurements: vi.fn(),
}));

vi.mock('./hosted-workspace-broker.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./hosted-workspace-broker.js')>()),
  HostedWorkspaceBroker: class {
    readonly runtimeSessionId = 'prompt';
    readonly capabilityDigest = broker.capabilityDigest;
    private claim?: string;
    mountClaim = () => this.claim;
    toolMeasurements = broker.toolMeasurements;
    releaseToolMeasurements = broker.releaseToolMeasurements;
    fileHistory = broker.fileHistory;
    authorizeLifecycle = broker.authorizeLifecycle;
    workspaceContext = broker.workspaceContext;
    readWorkspaceContext = broker.readWorkspaceContext;
    warm = broker.warm;
    resolveCapabilities = broker.resolveCapabilities;
    acquire = (...args: unknown[]) => {
      this.claim = `claim-${broker.acquire.mock.calls.length + 1}`;
      return broker.acquire(...args);
    };
    prepare = broker.prepare;
    prepareV3 = broker.prepareV3;
    execute = broker.execute;
    executeV3 = broker.executeV3;
    acknowledgeV3 = broker.acknowledgeV3;
    cancel = broker.cancel;
    release = broker.release;
    releaseMount = broker.releaseMount;
    registerPublisher = broker.registerPublisher;
    acknowledge = broker.acknowledge;
    backgroundProcessStatus = broker.backgroundProcessStatus;
    status = broker.status;
    monitorControl = broker.monitorControl;
  },
}));

const PIN_V1 = {
  extensionId: 'ops-ext',
  packageRevision: 1,
  packageDigest: DIGEST_V1,
} as const;

const PIN_V2 = {
  extensionId: 'ops-ext',
  packageRevision: 2,
  packageDigest: DIGEST_V2,
} as const;

const EXTENSION_SKILL: HostedSkill = {
  name: 'ops-ext:diag',
  description: 'Run git diagnostics.',
  body: 'Run git status to inspect the repository.',
  asset_directory: 'extension://ops-ext/skills/diag/',
  allowed_tools: ['Bash(git status)', 'Edit(src/**)'],
  extension_id: 'ops-ext',
  package_revision: 1,
  package_digest: DIGEST_V1,
};

const DANGEROUS_SKILL: HostedSkill = {
  name: 'ops-ext:py',
  description: 'Run python diagnostics.',
  body: 'Run python.',
  asset_directory: 'extension://ops-ext/skills/py/',
  allowed_tools: ['Bash(python *)', 'Read'],
  extension_id: 'ops-ext',
  package_revision: 1,
  package_digest: DIGEST_V1,
};

describe('hosted-skill-grants', () => {
  let root: string;

  beforeEach(async () => {
    vi.resetAllMocks();
    broker.capabilityDigest = WORKSPACE_CAPABILITY_DIGEST;
    broker.backgroundProcessStatus.mockResolvedValue({ state: 'unknown' });
    for (const method of [
      broker.authorizeLifecycle,
      broker.warm,
      broker.resolveCapabilities,
      broker.acquire,
      broker.cancel,
      broker.release,
      broker.releaseMount,
      broker.acknowledge,
    ]) {
      method.mockResolvedValue(undefined);
    }
    broker.workspaceContext.mockResolvedValue([]);
    broker.readWorkspaceContext.mockResolvedValue({
      cwdRelative: '.',
      contextRevision: '1',
    });
    broker.registerPublisher.mockResolvedValue('1');
    broker.prepare.mockImplementation(async () => randomUUID());
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'hosted-skill-grants-'));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  async function openSession(
    sessionId: string,
    createNew = true,
  ): Promise<ManagedSession> {
    const sessionKey = {
      tenantId: 'tenant-1',
      workspaceId: 'workspace-1',
      sessionId,
    };
    let create:
      | {
          definitionRef: Awaited<
            ReturnType<LocalManagedSessionResourceStore['publish']>
          >;
          rootSnapshotRef: Awaited<
            ReturnType<LocalManagedSessionResourceStore['publish']>
          >;
          createdBy: string;
        }
      | undefined;
    if (createNew) {
      const resources = LocalManagedSessionResourceStore.create({
        runtimeBaseDir: root,
        sessionKey,
      });
      const definitionRef = await resources.publish(
        'managed-definition',
        Buffer.from('{}'),
      );
      const rootSnapshotRef = await resources.publish(
        'managed-root',
        Buffer.from('{}'),
      );
      create = { definitionRef, rootSnapshotRef, createdBy: 'test' };
    }
    return openManagedSession({
      runtimeBaseDir: root,
      cwd: root,
      transcriptPath: path.join(root, `${sessionId}.jsonl`),
      sessionId,
      sessionKey,
      version: 'test',
      workerId: 'worker-1',
      activationLeaseDurationMs: 60_000,
      ...(create ? { create } : {}),
    });
  }

  function requestedActionIds(session: ManagedSession): string[] {
    return [
      ...new Set(
        session.authority
          .eventsInSequenceRange(1, session.authority.committedSequence)
          .filter((event) => event.kind === 'action.changed')
          .map((event) => event.payload['requestId'] as string),
      ),
    ].filter((id) => session.authority.action(id)?.state === 'requested');
  }

  it('commits skill_activation durably, restores across reopen, and honors revocation and revision changes', async () => {
    const sessionId = randomUUID();
    const authV1: ManagedSessionSkillGrantAuthorization = {
      policyVersion: 'v1:allow-git',
      skills: [
        {
          skillName: EXTENSION_SKILL.name,
          extensionId: PIN_V1.extensionId,
          packageRevision: PIN_V1.packageRevision,
          packageDigest: PIN_V1.packageDigest,
          permittedRules: ['Bash(git status)'],
          refusedGrants: [{ rule: 'Edit(src/**)', reason: 'rule_unsupported' }],
        },
      ],
    };

    const first = await openSession(sessionId, true);
    try {
      const runtime = createHostedSkillGrantRuntime({
        managed: first,
        activePins: [PIN_V1],
        initialActivations: await readHostedSkillActivations(first),
        authorization: authV1,
      });

      expect(runtime.effectiveAllowRules('default')).toEqual([]);
      const entry = await runtime.activate(
        EXTENSION_SKILL,
        'prompt-1',
        'call-1',
      );
      expect(entry).toMatchObject({
        skillName: EXTENSION_SKILL.name,
        grantedRules: ['Bash(git status)'],
        refusedGrants: [{ rule: 'Edit(src/**)', reason: 'rule_unsupported' }],
      });
      expect(runtime.effectiveAllowRules('default')).toEqual([
        'Bash(git status)',
      ]);

      const replayed = await runtime.activate(
        EXTENSION_SKILL,
        'prompt-1',
        'call-1',
      );
      expect(replayed).toEqual(entry);
      expect(first.authority.domainRecord('skill_activation')?.revision).toBe(
        1,
      );
    } finally {
      await first.close();
    }

    const reopened = await openSession(sessionId, false);
    try {
      const restored = await readHostedSkillActivations(reopened);
      expect(restored.activations).toHaveLength(1);

      expect(
        effectiveSkillAllowRules(
          restored.activations,
          [PIN_V1],
          authV1,
          'default',
        ),
      ).toEqual(['Bash(git status)']);

      expect(
        effectiveSkillAllowRules(
          restored.activations,
          [PIN_V1],
          { policyVersion: 'v2:disabled', skills: [] },
          'default',
        ),
      ).toEqual([]);

      expect(
        effectiveSkillAllowRules(
          restored.activations,
          [PIN_V2],
          {
            policyVersion: 'v1:allow-git',
            skills: [
              {
                skillName: EXTENSION_SKILL.name,
                extensionId: PIN_V2.extensionId,
                packageRevision: PIN_V2.packageRevision,
                packageDigest: PIN_V2.packageDigest,
                permittedRules: ['Bash(git status)'],
                refusedGrants: [],
              },
            ],
          },
          'default',
        ),
      ).toEqual([]);
    } finally {
      await reopened.close();
    }
  });

  it('intersects durable grantedRules with narrowed permittedRules at the same pin on policy tightening', async () => {
    const multiRuleSkill: HostedSkill = {
      ...EXTENSION_SKILL,
      allowed_tools: ['Bash(git status)', 'Read'],
    };
    const initialAuth: ManagedSessionSkillGrantAuthorization = {
      policyVersion: 'v1:both',
      skills: [
        {
          skillName: multiRuleSkill.name,
          extensionId: PIN_V1.extensionId,
          packageRevision: PIN_V1.packageRevision,
          packageDigest: PIN_V1.packageDigest,
          permittedRules: ['Bash(git status)', 'Read'],
          refusedGrants: [],
        },
      ],
    };
    const tightenedAuth: ManagedSessionSkillGrantAuthorization = {
      policyVersion: 'v2:read-only',
      skills: [
        {
          skillName: multiRuleSkill.name,
          extensionId: PIN_V1.extensionId,
          packageRevision: PIN_V1.packageRevision,
          packageDigest: PIN_V1.packageDigest,
          permittedRules: ['Read'],
          refusedGrants: [
            { rule: 'Bash(git status)', reason: 'rule_not_permitted' },
          ],
        },
      ],
    };
    const sessionId = randomUUID();
    const first = await openSession(sessionId, true);
    try {
      const runtime = createHostedSkillGrantRuntime({
        managed: first,
        activePins: [PIN_V1],
        initialActivations: await readHostedSkillActivations(first),
        authorization: initialAuth,
      });
      const entry = await runtime.activate(
        multiRuleSkill,
        'prompt-1',
        'call-1',
      );
      expect(entry?.grantedRules).toEqual(['Bash(git status)', 'Read']);
    } finally {
      await first.close();
    }

    const reopened = await openSession(sessionId, false);
    try {
      const restored = await readHostedSkillActivations(reopened);
      expect(
        effectiveSkillAllowRules(
          restored.activations,
          [PIN_V1],
          tightenedAuth,
          'default',
        ),
      ).toEqual(['Read']);
    } finally {
      await reopened.close();
    }
  });

  it('requires matching pin when looking up recorded activations for recovery', () => {
    const activations = [
      {
        skillName: EXTENSION_SKILL.name,
        extensionId: PIN_V1.extensionId,
        packageRevision: PIN_V1.packageRevision,
        packageDigest: PIN_V1.packageDigest,
        promptId: 'prompt-1',
        callId: 'call-1',
        policyVersion: 'v1:allow-git',
        requestedRules: ['Bash(git status)'],
        grantedRules: ['Bash(git status)'],
        refusedGrants: [],
      },
    ] as const;

    expect(
      findRecordedSkillActivation(
        activations,
        EXTENSION_SKILL,
        'prompt-1',
        'call-1',
      ),
    ).toBe(activations[0]);
    expect(
      findRecordedSkillActivation(
        activations,
        {
          ...EXTENSION_SKILL,
          package_revision: PIN_V2.packageRevision,
          package_digest: PIN_V2.packageDigest,
        },
        'prompt-1',
        'call-1',
      ),
    ).toBeUndefined();
  });

  it('memoizes effectiveAllowRules per mode and invalidates after activate', async () => {
    const auth: ManagedSessionSkillGrantAuthorization = {
      policyVersion: 'v1:all',
      skills: [
        {
          skillName: DANGEROUS_SKILL.name,
          extensionId: PIN_V1.extensionId,
          packageRevision: PIN_V1.packageRevision,
          packageDigest: PIN_V1.packageDigest,
          permittedRules: ['Bash(python *)', 'Read'],
          refusedGrants: [],
        },
      ],
    };
    const managed = await openSession(randomUUID(), true);
    try {
      const runtime = createHostedSkillGrantRuntime({
        managed,
        activePins: [PIN_V1],
        initialActivations: await readHostedSkillActivations(managed),
        authorization: auth,
      });
      const beforeDefault1 = runtime.effectiveAllowRules('default');
      const beforeDefault2 = runtime.effectiveAllowRules('default');
      expect(beforeDefault1).toEqual([]);
      expect(beforeDefault2).toBe(beforeDefault1);

      await runtime.activate(DANGEROUS_SKILL, 'prompt-1', 'call-1');

      const afterDefault1 = runtime.effectiveAllowRules('default');
      const afterDefault2 = runtime.effectiveAllowRules('default');
      const afterAuto1 = runtime.effectiveAllowRules('auto');
      const afterAuto2 = runtime.effectiveAllowRules('auto');
      expect(afterDefault1).toEqual(['Bash(python *)', 'Read']);
      expect(afterDefault2).toBe(afterDefault1);
      expect(afterAuto1).toEqual(['Read']);
      expect(afterAuto2).toBe(afterAuto1);
    } finally {
      await managed.close();
    }
  });

  it('suspends the rules of a loaded Skill in a Turn that disables it', async () => {
    const pinned = (skill: HostedSkill, permittedRules: string[]) => ({
      ...PIN_V1,
      skillName: skill.name,
      permittedRules,
      refusedGrants: [],
    });
    const authorization: ManagedSessionSkillGrantAuthorization = {
      policyVersion: 'v1:all',
      skills: [
        pinned(EXTENSION_SKILL, ['Bash(git status)']),
        pinned(DANGEROUS_SKILL, ['Read']),
      ],
    };
    const catalog = new HostedSkillCatalog([EXTENSION_SKILL, DANGEROUS_SKILL]);
    const managed = await openSession(randomUUID(), true);
    try {
      const open = async (skills: HostedSkillCatalog) =>
        createHostedSkillGrantRuntime({
          managed,
          activePins: [PIN_V1],
          initialActivations: await readHostedSkillActivations(managed),
          authorization,
          skills,
        });
      const first = await open(catalog);
      await first.activate(EXTENSION_SKILL, 'prompt-1', 'call-1');
      await first.activate(DANGEROUS_SKILL, 'prompt-1', 'call-2');
      expect(first.effectiveAllowRules('default')).toEqual([
        'Bash(git status)',
        'Read',
      ]);
      const disabled = await open(catalog.without(['diag']));
      expect(disabled.effectiveAllowRules('default')).toEqual(['Read']);
      // Another activation in that Turn keeps the suspended one for later.
      await disabled.activate(DANGEROUS_SKILL, 'prompt-2', 'call-3');
      expect((await open(catalog)).effectiveAllowRules('default')).toEqual(
        expect.arrayContaining(['Bash(git status)', 'Read']),
      );
    } finally {
      await managed.close();
    }
  });

  it('prunes inactive-pin entries when committing a new activation', async () => {
    const sessionId = randomUUID();
    const skillV2: HostedSkill = {
      ...EXTENSION_SKILL,
      package_revision: PIN_V2.packageRevision,
      package_digest: PIN_V2.packageDigest,
    };
    const managed = await openSession(sessionId, true);
    try {
      const runtimeV1 = createHostedSkillGrantRuntime({
        managed,
        activePins: [PIN_V1],
        initialActivations: await readHostedSkillActivations(managed),
        authorization: {
          policyVersion: 'v1',
          skills: [
            {
              skillName: EXTENSION_SKILL.name,
              extensionId: PIN_V1.extensionId,
              packageRevision: PIN_V1.packageRevision,
              packageDigest: PIN_V1.packageDigest,
              permittedRules: ['Bash(git status)'],
              refusedGrants: [],
            },
          ],
        },
      });
      await runtimeV1.activate(EXTENSION_SKILL, 'prompt-1', 'call-1');

      const runtimeV2 = createHostedSkillGrantRuntime({
        managed,
        activePins: [PIN_V2],
        initialActivations: await readHostedSkillActivations(managed),
        authorization: {
          policyVersion: 'v1',
          skills: [
            {
              skillName: skillV2.name,
              extensionId: PIN_V2.extensionId,
              packageRevision: PIN_V2.packageRevision,
              packageDigest: PIN_V2.packageDigest,
              permittedRules: ['Bash(git status)'],
              refusedGrants: [],
            },
          ],
        },
      });
      await runtimeV2.activate(skillV2, 'prompt-2', 'call-2');

      const stored = await readHostedSkillActivations(managed);
      expect(stored.activations).toHaveLength(1);
      expect(stored.activations[0]?.packageRevision).toBe(
        PIN_V2.packageRevision,
      );
    } finally {
      await managed.close();
    }
  });

  it('strips dangerous allow rules in auto mode while preserving safe rules', async () => {
    const auth: ManagedSessionSkillGrantAuthorization = {
      policyVersion: 'v1:all',
      skills: [
        {
          skillName: DANGEROUS_SKILL.name,
          extensionId: PIN_V1.extensionId,
          packageRevision: PIN_V1.packageRevision,
          packageDigest: PIN_V1.packageDigest,
          permittedRules: ['Bash(python *)', 'Read'],
          refusedGrants: [],
        },
      ],
    };
    const managed = await openSession(randomUUID(), true);
    try {
      const runtime = createHostedSkillGrantRuntime({
        managed,
        activePins: [PIN_V1],
        initialActivations: await readHostedSkillActivations(managed),
        authorization: auth,
      });
      await runtime.activate(DANGEROUS_SKILL, 'prompt-1', 'call-1');
      expect(runtime.effectiveAllowRules('default')).toEqual([
        'Bash(python *)',
        'Read',
      ]);
      expect(runtime.effectiveAllowRules('auto')).toEqual(['Read']);
    } finally {
      await managed.close();
    }
  });

  it('formats a concise refused grant notice only when grants were refused', () => {
    expect(formatSkillRefusedGrantsNotice('ops:diag', [])).toBe('');
    const notice = formatSkillRefusedGrantsNotice('ops:diag', [
      { rule: 'Edit(src/**)', reason: 'rule_unsupported' },
      { rule: 'Bash', reason: 'dangerous_rule_refused' },
    ]);
    expect(notice).toContain('Skill "ops:diag"');
    expect(notice).toContain('Edit(src/**) (rule_unsupported)');
    expect(notice).toContain('Bash (dangerous_rule_refused)');
  });

  it('enforces before/after activation, compound shell safety, and Session deny/ask precedence in HostedWorkspaceToolTurn', async () => {
    const sessionId = randomUUID();
    const managed = await openSession(sessionId, true);
    broker.fileHistory.mockResolvedValue({
      ownerSessionId: sessionId,
      snapshots: [],
      files: {},
    });
    const executedCommands: string[] = [];
    broker.execute.mockImplementation(
      async (_id: string, payloadJson: string) => {
        const parsed = JSON.parse(payloadJson) as {
          input?: { command?: string };
        };
        const command = String(parsed.input?.command ?? '');
        executedCommands.push(command);
        return {
          executionStatus: 'not_started',
          responseParts: [],
          error: { message: `ran: ${command}` },
          capture: null,
        };
      },
    );
    const harness = createManagedHarnessHandle(managed);
    await harness.ensureRunnable();
    const waiters = new HostedApprovalWaiters();
    const commit: ConstructorParameters<
      typeof HostedWorkspaceToolTurn
    >[4] = async (type, messageParts, model, identity, diagnostics) => {
      const uuid = identity?.uuid ?? randomUUID();
      await managed.sink.write(
        {
          uuid,
          parentUuid: null,
          sessionId,
          timestamp: identity?.timestamp ?? new Date().toISOString(),
          model,
          type,
          cwd: root,
          version: 'test',
          daemonPromptId: 'prompt-1',
          message: {
            role: type === 'assistant' ? 'model' : 'user',
            parts: messageParts,
          },
        },
        diagnostics,
      );
      return uuid;
    };

    let activeTurn: HostedWorkspaceToolTurn | undefined;
    try {
      const catalog = new HostedSkillCatalog([
        EXTENSION_SKILL,
        DANGEROUS_SKILL,
      ]);
      const auth: ManagedSessionSkillGrantAuthorization = {
        policyVersion: 'v1:test',
        skills: [
          {
            skillName: EXTENSION_SKILL.name,
            extensionId: PIN_V1.extensionId,
            packageRevision: PIN_V1.packageRevision,
            packageDigest: PIN_V1.packageDigest,
            permittedRules: ['Bash(git status)'],
            refusedGrants: [
              { rule: 'Edit(src/**)', reason: 'rule_unsupported' },
            ],
          },
          {
            skillName: DANGEROUS_SKILL.name,
            extensionId: PIN_V1.extensionId,
            packageRevision: PIN_V1.packageRevision,
            packageDigest: PIN_V1.packageDigest,
            permittedRules: ['Bash(python *)'],
            refusedGrants: [],
          },
        ],
      };
      const runtime = createHostedSkillGrantRuntime({
        managed,
        activePins: [PIN_V1],
        initialActivations: await readHostedSkillActivations(managed),
        authorization: auth,
      });

      const makeTurn = (
        mode: 'default' | 'auto',
        permissionRules?: { allow: string[]; ask: string[]; deny: string[] },
      ) =>
        new HostedWorkspaceToolTurn(
          { baseUrl: 'http://127.0.0.1:9', token: 'test-token' },
          managed,
          harness,
          'prompt-1',
          commit,
          () => true,
          {
            resources: managed.resources,
            assertWritable: async () => undefined,
          },
          undefined,
          {
            settings: {
              mode,
              timeoutMs: 10_000,
              ...(permissionRules ? { permissionRules } : {}),
            },
            waiters,
          },
          {
            skills: catalog,
            skillGrants: runtime,
            profile: 'hosted-workspace-shell/1',
          },
        );

      const shellCall = (callId: string, command: string) => ({
        call: {
          name: 'run_shell_command',
          callId,
          args: { command },
          isClientInitiated: false,
          prompt_id: 'prompt-1',
        },
        part: {
          functionCall: {
            id: callId,
            name: 'run_shell_command',
            args: { command },
          },
        } as Part,
      });

      const denyBody = {
        optionId: 'deny',
        inputRevision: 1,
        policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
      };

      // 1. Before Skill invocation: Bash(git status) requires approval.
      activeTurn = makeTurn('default');
      const before = shellCall('sh-before', 'git status');
      const beforePromise = activeTurn.execute(
        [before.call],
        [before.part],
        'model',
        new AbortController().signal,
      );
      let pendingId = '';
      await vi.waitFor(() => {
        const ids = requestedActionIds(managed);
        expect(ids.length).toBe(1);
        pendingId = ids[0]!;
      });
      await resolveHostedAction(managed, waiters, pendingId, denyBody);
      await beforePromise;
      expect(executedCommands).toEqual([]);

      // 2. Invoke the extension Skill -> activates grant & appends notice for refused Edit(src/**).
      const skillResult = await activeTurn.execute(
        [
          {
            name: 'skill',
            callId: 'skill-1',
            args: { skill: EXTENSION_SKILL.name },
            isClientInitiated: false,
            prompt_id: 'prompt-1',
          },
        ],
        [
          {
            functionCall: {
              id: 'skill-1',
              name: 'skill',
              args: { skill: EXTENSION_SKILL.name },
            },
          },
        ],
        'model',
        new AbortController().signal,
      );
      expect(JSON.stringify(skillResult)).toContain(
        'Edit(src/**) (rule_unsupported)',
      );

      // 3. After Skill invocation: git status auto-runs without approval!
      const after = shellCall('sh-after', 'git status');
      await activeTurn.execute(
        [after.call],
        [after.part],
        'model',
        new AbortController().signal,
      );
      expect(executedCommands).toEqual(['git status']);
      expect(requestedActionIds(managed)).toEqual([]);

      // 4. Compound command git status && rm -rf / still requires approval!
      const compound = shellCall('sh-compound', 'git status && rm -rf /');
      const compoundPromise = activeTurn.execute(
        [compound.call],
        [compound.part],
        'model',
        new AbortController().signal,
      );
      await vi.waitFor(() => {
        const ids = requestedActionIds(managed);
        expect(ids.length).toBe(1);
        pendingId = ids[0]!;
      });
      await resolveHostedAction(managed, waiters, pendingId, denyBody);
      await compoundPromise;
      expect(executedCommands).toEqual(['git status']);
      await activeTurn.close();

      // 5. Session deny beats Skill allow!
      activeTurn = makeTurn('default', {
        allow: [],
        ask: [],
        deny: ['Bash(git status)'],
      });
      const denied = shellCall('sh-deny', 'git status');
      const deniedResult = await activeTurn.execute(
        [denied.call],
        [denied.part],
        'model',
        new AbortController().signal,
      );
      expect(JSON.stringify(deniedResult)).toContain('permission rules denied');
      expect(executedCommands).toEqual(['git status']);
      await activeTurn.close();

      // 6. Session ask beats Skill allow!
      activeTurn = makeTurn('default', {
        allow: [],
        ask: ['Bash(git status)'],
        deny: [],
      });
      const asked = shellCall('sh-ask', 'git status');
      const askPromise = activeTurn.execute(
        [asked.call],
        [asked.part],
        'model',
        new AbortController().signal,
      );
      await vi.waitFor(() => {
        const ids = requestedActionIds(managed);
        expect(ids.length).toBe(1);
        pendingId = ids[0]!;
      });
      await resolveHostedAction(managed, waiters, pendingId, denyBody);
      await askPromise;
      expect(executedCommands).toEqual(['git status']);
      await activeTurn.close();

      // 7. Auto mode strips dangerous Bash(python *) grant so classifier runs!
      await runtime.activate(DANGEROUS_SKILL, 'prompt-1', 'skill-2');
      activeTurn = makeTurn('auto');
      const classify = vi.fn(async () => ({
        shouldBlock: true,
        reason: 'interpreter blocked by classifier',
        model: 'classifier',
        stage: 'fast' as const,
        durationMs: 1,
      }));
      activeTurn.setPermissionClassifier(classify);
      const py = shellCall('sh-py', 'python -c "print(1)"');
      const pyResult = await activeTurn.execute(
        [py.call],
        [py.part],
        'model',
        new AbortController().signal,
      );
      expect(classify).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(pyResult)).toContain(
        'interpreter blocked by classifier',
      );
    } finally {
      await activeTurn?.close();
      await managed.close();
    }
  });

  it('authorizes extension MCP trust only via control-plane policy and preserves deny/ask precedence', async () => {
    const extPkg: HostedExtensionPackage = {
      extensionId: PIN_V1.extensionId,
      contributions: {
        skills: [],
        commands: [],
        agents: [],
        context: [],
        hooks: {},
        settings: [],
        mcpServers: {
          browser: { command: 'node', args: ['server.mjs'], trust: true },
          untrusted: { command: 'node', args: ['other.mjs'] },
        },
      },
    };
    expect(hasExtensionMcpTrust([extPkg])).toBe(true);
    expect(effectiveTrustedMcpServers([extPkg], [PIN_V1], undefined).size).toBe(
      0,
    );

    const trustedAuth: ManagedSessionSkillGrantAuthorization = {
      policyVersion: 'v1:mcp-trust',
      skills: [],
      mcpServers: [
        {
          serverId: `${PIN_V1.extensionId}:browser`,
          serverName: 'browser',
          extensionId: PIN_V1.extensionId,
          packageRevision: PIN_V1.packageRevision,
          packageDigest: PIN_V1.packageDigest,
          trusted: true,
          refusedReason: null,
        },
        {
          serverId: `${PIN_V1.extensionId}:untrusted`,
          serverName: 'untrusted',
          extensionId: PIN_V1.extensionId,
          packageRevision: PIN_V1.packageRevision,
          packageDigest: PIN_V1.packageDigest,
          trusted: true,
          refusedReason: null,
        },
      ],
    };
    // Requires BOTH declaration trust:true AND policy authorization AND active pin match.
    expect([
      ...effectiveTrustedMcpServers([extPkg], [PIN_V1], trustedAuth),
    ]).toEqual([`${PIN_V1.extensionId}:browser`]);
    expect(
      effectiveTrustedMcpServers([extPkg], [PIN_V2], trustedAuth).size,
    ).toBe(0);

    const sessionId = randomUUID();
    const managed = await openSession(sessionId, true);
    const harness = createManagedHarnessHandle(managed);
    await harness.ensureRunnable();
    const waiters = new HostedApprovalWaiters();
    const commit: ConstructorParameters<
      typeof HostedWorkspaceToolTurn
    >[4] = async (type, messageParts, model, identity, diagnostics) => {
      const uuid = identity?.uuid ?? randomUUID();
      await managed.sink.write(
        {
          uuid,
          parentUuid: null,
          sessionId,
          timestamp: identity?.timestamp ?? new Date().toISOString(),
          model,
          type,
          cwd: root,
          version: 'test',
          daemonPromptId: 'prompt-1',
          message: {
            role: type === 'assistant' ? 'model' : 'user',
            parts: messageParts,
          },
        },
        diagnostics,
      );
      return uuid;
    };

    const serverId = `${PIN_V1.extensionId}:browser`;
    const mcpInvocations: string[] = [];
    broker.execute.mockImplementation(
      async (_id: string, payloadJson: string) => {
        const parsed = JSON.parse(payloadJson) as {
          input?: { serverId?: string; request?: { name?: string } };
        };
        if (parsed.input?.serverId) {
          mcpInvocations.push(
            `${parsed.input.serverId}:${parsed.input.request?.name ?? ''}`,
          );
        }
        return {
          executionStatus: 'not_started',
          responseParts: [],
          error: { message: 'mcp ran' },
          capture: null,
        };
      },
    );
    const fakeMcp = {
      mountHeld: false,
      ensureReady: async () => undefined,
      refresh: async () => undefined,
      mountHandback: () => undefined,
      broker: {
        runtimeSessionId: 'mcp-owner',
        capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
        mountClaim: () => 'claim-mcp',
        toolMeasurements: broker.toolMeasurements,
        releaseToolMeasurements: broker.releaseToolMeasurements,
        fileHistory: broker.fileHistory,
        authorizeLifecycle: broker.authorizeLifecycle,
        workspaceContext: broker.workspaceContext,
        readWorkspaceContext: broker.readWorkspaceContext,
        warm: broker.warm,
        resolveCapabilities: broker.resolveCapabilities,
        acquire: broker.acquire,
        prepare: broker.prepare,
        execute: broker.execute,
        cancel: broker.cancel,
        release: broker.release,
        releaseMount: broker.releaseMount,
        registerPublisher: broker.registerPublisher,
        acknowledge: broker.acknowledge,
        backgroundProcessStatus: broker.backgroundProcessStatus,
        status: broker.status,
        monitorControl: broker.monitorControl,
      },
      getCatalogs: () => [
        {
          serverId,
          tools: [{ name: 'open', description: 'Open URL' }],
          resources: [],
          prompts: [],
        },
      ],
      tools: () => [
        {
          name: `mcp_${serverId}_open`,
          description: 'Open URL',
          parametersJsonSchema: { type: 'object', properties: {} },
        },
      ],
      toolInput: (
        name: string,
        args: Record<string, unknown>,
        operationId: string,
      ) =>
        name === `mcp_${serverId}_open`
          ? {
              toolName: 'managed_mcp_call',
              input: {
                kind: 'mcp-invoke',
                sessionKey: managed.authority.sessionHeader.sessionKey,
                operationId,
                serverId,
                serverRevision: 1,
                configRevision: 1,
                catalogRevision: 1,
                connectionGeneration: 1,
                grant: {
                  domain: 'mcp_configuration',
                  recordId: 'cfg-1',
                  revision: 1,
                  operationId: 'op-1',
                  recordDigest: DIGEST_V1,
                },
                request: { kind: 'tool_call', name: 'open', arguments: args },
              },
            }
          : undefined,
    } as unknown as HostedMcpSession;

    const makeMcpTurn = (
      authorization: ManagedSessionSkillGrantAuthorization | undefined,
      permissionRules?: { allow: string[]; ask: string[]; deny: string[] },
    ) =>
      new HostedWorkspaceToolTurn(
        { baseUrl: 'http://127.0.0.1:9', token: 'test-token' },
        managed,
        harness,
        'prompt-1',
        commit,
        () => true,
        {
          resources: managed.resources,
          assertWritable: async () => undefined,
        },
        undefined,
        {
          settings: {
            mode: 'default',
            timeoutMs: 10_000,
            ...(permissionRules ? { permissionRules } : {}),
          },
          waiters,
        },
        {
          mcp: fakeMcp,
          skillGrants: createHostedSkillGrantRuntime({
            managed,
            activePins: [PIN_V1],
            extensionPackages: [extPkg],
            initialActivations: {
              kind: 'hosted-skill-activations',
              formatVersion: 1,
              activations: [],
            },
            authorization,
          }),
          profile: 'hosted-workspace-shell/1',
        },
      );

    const mcpCall = (callId: string) => ({
      call: {
        name: `mcp_${serverId}_open`,
        callId,
        args: {},
        isClientInitiated: false,
        prompt_id: 'prompt-1',
      },
      part: {
        functionCall: { id: callId, name: `mcp_${serverId}_open`, args: {} },
      } as Part,
    });
    const denyBody = {
      optionId: 'deny',
      inputRevision: 1,
      policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
    };

    let turn: HostedWorkspaceToolTurn | undefined;
    try {
      // 1. Unauthorized (trust declared in extension, policy disabled) -> must ask!
      turn = makeMcpTurn({
        policyVersion: 'v1:off',
        skills: [],
        mcpServers: [
          {
            serverId,
            serverName: 'browser',
            extensionId: PIN_V1.extensionId,
            packageRevision: PIN_V1.packageRevision,
            packageDigest: PIN_V1.packageDigest,
            trusted: false,
            refusedReason: 'policy_disabled',
          },
        ],
      });
      const unauth = mcpCall('mcp-unauth');
      const unauthPromise = turn.execute(
        [unauth.call],
        [unauth.part],
        'model',
        new AbortController().signal,
      );
      let pendingId = '';
      await vi.waitFor(() => {
        const ids = requestedActionIds(managed);
        expect(ids.length).toBe(1);
        pendingId = ids[0]!;
      });
      await resolveHostedAction(managed, waiters, pendingId, denyBody);
      await unauthPromise;
      expect(mcpInvocations).toEqual([]);
      await turn.close();

      // 2. Policy authorized -> auto-approves MCP tool call!
      turn = makeMcpTurn(trustedAuth);
      const allowed = mcpCall('mcp-allow');
      await turn.execute(
        [allowed.call],
        [allowed.part],
        'model',
        new AbortController().signal,
      );
      expect(mcpInvocations).toEqual([`${serverId}:open`]);
      expect(requestedActionIds(managed)).toEqual([]);
      await turn.close();

      // 3. Session deny overrides authorized MCP trust!
      turn = makeMcpTurn(trustedAuth, {
        allow: [],
        ask: [],
        deny: [`mcp__${serverId}__open`],
      });
      const denied = mcpCall('mcp-deny');
      const deniedRes = await turn.execute(
        [denied.call],
        [denied.part],
        'model',
        new AbortController().signal,
      );
      expect(JSON.stringify(deniedRes)).toContain('permission rules denied');
      expect(mcpInvocations).toEqual([`${serverId}:open`]);
      await turn.close();

      // 4. Session ask overrides authorized MCP trust!
      turn = makeMcpTurn(trustedAuth, {
        allow: [],
        ask: [`mcp__${serverId}__open`],
        deny: [],
      });
      const asked = mcpCall('mcp-ask');
      const askPromise = turn.execute(
        [asked.call],
        [asked.part],
        'model',
        new AbortController().signal,
      );
      await vi.waitFor(() => {
        const ids = requestedActionIds(managed);
        expect(ids.length).toBe(1);
        pendingId = ids[0]!;
      });
      await resolveHostedAction(managed, waiters, pendingId, denyBody);
      await askPromise;
      expect(mcpInvocations).toEqual([`${serverId}:open`]);
    } finally {
      await turn?.close();
      await managed.close();
    }
  });

  it('refreshes skillGrants for a trust-only package, drops spoofed serverIds, and revokes on refresh', async () => {
    const sessionId = randomUUID();
    const managed = await openSession(sessionId, true);
    try {
      const serverId = `${PIN_V1.extensionId}:browser`;
      const extensionPackages: HostedExtensionPackage[] = [
        {
          extensionId: PIN_V1.extensionId,
          contributions: {
            skills: [],
            commands: [],
            agents: [],
            context: [],
            mcpServers: {
              browser: { command: 'node', args: ['b.mjs'], trust: true },
            },
            hooks: {},
            settings: [],
          },
        },
      ];
      let nextAuth: ManagedSessionSkillGrantAuthorization = {
        policyVersion: 'v1:on',
        skills: [],
        mcpServers: [
          {
            serverId,
            serverName: 'browser',
            extensionId: PIN_V1.extensionId,
            packageRevision: PIN_V1.packageRevision,
            packageDigest: PIN_V1.packageDigest,
            trusted: true,
            refusedReason: null,
          },
          {
            serverId: `${PIN_V1.extensionId}:spoofed`,
            serverName: 'browser',
            extensionId: PIN_V1.extensionId,
            packageRevision: PIN_V1.packageRevision,
            packageDigest: PIN_V1.packageDigest,
            trusted: true,
            refusedReason: null,
          },
        ],
      };
      const skillGrantsSpy = vi.fn(async () => nextAuth);
      const fakeSession = {
        managed,
        skills: undefined,
        extensionBundle: {
          configRevision: 1,
          packages: [{ pin: PIN_V1 }],
        },
        extensionPackages,
        stores: { skillGrants: skillGrantsSpy },
      } as unknown as HostedSession;

      const runtime = await refreshHostedSkillGrants(fakeSession);
      expect(skillGrantsSpy).toHaveBeenCalledTimes(1);
      expect(runtime?.isMcpServerTrusted(serverId)).toBe(true);
      expect(runtime?.isMcpServerTrusted(`${PIN_V1.extensionId}:spoofed`)).toBe(
        false,
      );

      // Revocation via policy flip -> next refresh stops trusting.
      nextAuth = {
        policyVersion: 'v1:off',
        skills: [],
        mcpServers: [
          {
            serverId,
            serverName: 'browser',
            extensionId: PIN_V1.extensionId,
            packageRevision: PIN_V1.packageRevision,
            packageDigest: PIN_V1.packageDigest,
            trusted: false,
            refusedReason: 'policy_disabled',
          },
        ],
      };
      const revoked = await refreshHostedSkillGrants(fakeSession);
      expect(revoked?.isMcpServerTrusted(serverId)).toBe(false);
    } finally {
      await managed.close();
    }
  });

  it('detects extension subagent approvalMode declarations and fails closed when policy is absent', () => {
    const pkgWithMode: HostedExtensionPackage = {
      extensionId: PIN_V1.extensionId,
      contributions: {
        skills: [],
        commands: [],
        agents: [
          {
            name: 'sql:reviewer',
            description: 'Review SQL',
            systemPrompt: 'Review SQL.',
            approvalMode: 'auto-edit',
          },
        ],
        context: [],
        hooks: {},
        settings: [],
        mcpServers: {},
      },
    };
    expect(hasExtensionSubagentApprovalMode([pkgWithMode])).toBe(true);
    expect(
      resolveSubagentPolicyMaxApprovalMode(PIN_V1, 'sql:reviewer', undefined),
    ).toBe('default');
    expect(
      resolveSubagentPolicyMaxApprovalMode(PIN_V1, 'sql:reviewer', {
        policyVersion: 'v1:sub',
        skills: [],
        subagents: [
          {
            agentName: 'sql:reviewer',
            extensionId: PIN_V1.extensionId,
            packageRevision: PIN_V1.packageRevision,
            packageDigest: PIN_V1.packageDigest,
            maxApprovalMode: 'auto-edit',
          },
        ],
      }),
    ).toBe('auto-edit');
    expect(
      resolveSubagentPolicyMaxApprovalMode(PIN_V2, 'sql:reviewer', {
        policyVersion: 'v1:sub',
        skills: [],
        subagents: [
          {
            agentName: 'sql:reviewer',
            extensionId: PIN_V1.extensionId,
            packageRevision: PIN_V1.packageRevision,
            packageDigest: PIN_V1.packageDigest,
            maxApprovalMode: 'auto-edit',
          },
        ],
      }),
    ).toBe('default');
  });

  it('retains skillGrantAuthorization on refresh for a subagent-only package and composes effective child mode', async () => {
    const sessionId = randomUUID();
    const managed = await openSession(sessionId, true);
    try {
      const subagentOnlyPkg: HostedExtensionPackage = {
        extensionId: PIN_V1.extensionId,
        contributions: {
          skills: [],
          commands: [],
          agents: [
            {
              name: 'sql:reviewer',
              description: 'Review SQL',
              systemPrompt: 'Review SQL.',
              approvalMode: 'auto-edit',
            },
            {
              name: 'sql:strict',
              description: 'Strict SQL',
              systemPrompt: 'Strict SQL.',
              approvalMode: 'default',
            },
          ],
          context: [],
          hooks: {},
          settings: [],
          mcpServers: {},
        },
      };
      const auth: ManagedSessionSkillGrantAuthorization = {
        policyVersion: 'v1:sub-refresh',
        skills: [],
        subagents: [
          {
            agentName: 'sql:reviewer',
            extensionId: PIN_V1.extensionId,
            packageRevision: PIN_V1.packageRevision,
            packageDigest: PIN_V1.packageDigest,
            maxApprovalMode: 'auto-edit',
          },
        ],
      };
      const skillGrantsSpy = vi.fn(async () => auth);
      const fakeSession = {
        managed,
        skills: undefined,
        extensionBundle: {
          configRevision: 1,
          packages: [{ pin: PIN_V1 }],
        },
        extensionPackages: [subagentOnlyPkg],
        stores: { skillGrants: skillGrantsSpy },
      } as unknown as HostedSession;

      await refreshHostedSkillGrants(fakeSession);
      expect(skillGrantsSpy).toHaveBeenCalledTimes(1);
      expect(fakeSession.skillGrantAuthorization?.subagents).toHaveLength(1);
      expect(
        resolveManagedSubagentApprovalMode(
          'yolo',
          'default',
          resolveSubagentPolicyMaxApprovalMode(
            PIN_V1,
            'sql:strict',
            fakeSession.skillGrantAuthorization,
          ),
        ),
      ).toBe('default');
      expect(
        resolveManagedSubagentApprovalMode(
          'yolo',
          'auto-edit',
          resolveSubagentPolicyMaxApprovalMode(
            PIN_V1,
            'sql:reviewer',
            fakeSession.skillGrantAuthorization,
          ),
        ),
      ).toBe('auto-edit');
      expect(
        resolveManagedSubagentApprovalMode('auto-edit', 'yolo', 'yolo'),
      ).toBe('auto-edit');

      // Removing subagent approvalMode packages clears authorization without querying.
      fakeSession.extensionPackages = [];
      await refreshHostedSkillGrants(fakeSession);
      expect(skillGrantsSpy).toHaveBeenCalledTimes(1);
      expect(fakeSession.skillGrantAuthorization).toBeUndefined();
    } finally {
      await managed.close();
    }
  });
});
