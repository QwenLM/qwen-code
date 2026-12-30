/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type AcceptedResultRun,
  type ChildAgentRun,
  type ChildAgentStopReason,
  type ChildCompletion,
  type ChildSessionRun,
  type ChildWorkspaceMode,
  type WorkflowRun,
} from './managed-child-run-record.js';
import type { ChildAcceptance } from './managed-child-acceptance-record.js';
import {
  parseDefinitionPin,
  type DefinitionPin,
} from './managed-extension-record.js';
import {
  parseManagedShellEnvironment,
  type ManagedShellEnvironment,
} from './managed-shell-environment.js';
import {
  parseManagedExtensionPin,
  type ManagedExtensionPin,
} from './managed-extension-package.js';
import {
  assertManagedSessionDurableRef,
  ManagedSessionRecordError,
  type ManagedSessionDurableRef,
  type ManagedSessionJsonValue,
} from './managed-session-records.js';

// H4b of #12827: the pure construction side of the six child operations —
// every revision body the child Session runtime commits, plus the launch
// admission bounds and the idempotency identities the control plane's relay
// derives from them. Writers go through the verb funnel
// (packages/serve/src/hosted-child-agent-session.ts), which serializes
// these builders onto `commitExtensionRecord`; the Java store replays the
// same bodies for its own checks. See
// docs/design/2026-10-07-managed-child-session-runtime.md.

/** The launch admission and copy bounds of the first runtime slice. */
export const MANAGED_CHILD_LIMITS = Object.freeze({
  /** The contract cap is 8; the first runtime slice admits depth 1 only. */
  maxDepth: 1,
  maxActivePerScope: 4,
  /**
   * The launches one owner scope may make over the Session's lifetime
   * (H4c): every committed child Session run counts, ended or not, since
   * each one cost a creation attempt and grows the journal its rebuild
   * replays.
   */
  maxLaunchesPerScope: 64,
  maxEnvelopeBytes: 32 * 1024,
  maxDescriptionBytes: 512,
  // The result copy is pinned to the parent Session's durable inline
  // bound, never wider: a copy the resource store cannot inline takes the
  // relay's quota refusal with its proven classification instead of a
  // deterministic publish failure on every retry.
  maxResultBytes: 64 * 1024,
} as const);

/**
 * The workspace isolation policies a launch may name. `worktree` (#13753
 * I2) also needs a host that serves child Workspaces, and `snapshot` (I3)
 * one that serves read-only snapshots as well.
 */
export const MANAGED_CHILD_ADMITTED_WORKSPACE_MODES: readonly ChildWorkspaceMode[] =
  Object.freeze(['shared', 'worktree', 'snapshot']);

export interface PublicChildModelRoute {
  readonly authType: string;
  readonly endpointDigest: string;
  readonly providerPin: string;
  readonly origin?: {
    readonly modelId: string;
    readonly authType: string;
    readonly endpointDigest: string;
    readonly providerPin: string;
  };
}

export function parsePublicChildModelRoute(
  value: unknown,
): PublicChildModelRoute {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ManagedSessionRecordError('Invalid public child model route.');
  }
  const route = value as Record<string, unknown>;
  if (
    Object.keys(route).sort().join(',') !==
      (Object.hasOwn(route, 'origin')
        ? 'authType,endpointDigest,origin,providerPin'
        : 'authType,endpointDigest,providerPin') ||
    typeof route['authType'] !== 'string' ||
    !/^[a-z][a-z0-9_-]{0,63}$/.test(route['authType']) ||
    typeof route['endpointDigest'] !== 'string' ||
    !/^[a-f0-9]{64}$/.test(route['endpointDigest']) ||
    typeof route['providerPin'] !== 'string' ||
    !/^[a-f0-9]{64}$/.test(route['providerPin'])
  ) {
    throw new ManagedSessionRecordError('Invalid public child model route.');
  }
  let origin: PublicChildModelRoute['origin'];
  if (Object.hasOwn(route, 'origin')) {
    const value = route['origin'];
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new ManagedSessionRecordError('Invalid public child model origin.');
    const source = value as Record<string, unknown>;
    if (
      Object.keys(source).sort().join(',') !==
        'authType,endpointDigest,modelId,providerPin' ||
      typeof source['modelId'] !== 'string' ||
      !source['modelId'].trim() ||
      source['modelId'].length > 128
    )
      throw new ManagedSessionRecordError('Invalid public child model origin.');
    origin = Object.freeze({
      modelId: source['modelId'],
      ...parsePublicChildModelRoute({
        authType: source['authType'],
        endpointDigest: source['endpointDigest'],
        providerPin: source['providerPin'],
      }),
    });
  }
  return Object.freeze({
    authType: route['authType'] as string,
    endpointDigest: route['endpointDigest'] as string,
    providerPin: route['providerPin'] as string,
    ...(origin ? { origin } : {}),
  });
}

export interface PublicChildLaunchSnapshot {
  readonly version: 1 | 2;
  readonly sourcePromptId: string;
  readonly approvalMode: 'default' | 'auto-edit' | 'yolo';
  readonly approvalRevision: number;
  readonly modelId: string;
  readonly modelRevision: number;
  readonly modelRoute: PublicChildModelRoute;
  readonly skillsRef: ManagedSessionDurableRef | null;
  readonly extensionAgent?: PublicChildExtensionAgent;
}

export interface PublicChildMcpGrant {
  readonly serverName: string;
  readonly configurationId: string;
  readonly operationName: string;
  readonly definitionDigest: string;
  readonly inputSchemaDigest: string;
  readonly catalogRef: ManagedSessionDurableRef;
}

// The canonical MCP matcher treats `.`, `:` and `_` as one spelling inside a
// server or tool segment; a deny rule written in the flattened form must cover
// a grant minted under the raw selector and vice versa. `*` stays literal so
// deny-all (`mcp__*`, `mcp__*__*`) and trailing-`*` prefixes keep their meaning.
function normalizeMcpSelectorSpelling(spelling: string): string {
  return spelling.replace(/[^A-Za-z0-9_*-]/g, '_');
}

export function admitsPublicChildMcpTool(
  serverName: string,
  operationName: string,
  tools?: readonly string[],
  disallowed?: readonly string[],
  extensionId?: string,
): boolean {
  const servers = extensionId
    ? [`mcp__${extensionId}:${serverName}`, `mcp__${serverName}`]
    : [`mcp__${serverName}`];
  const names = servers.map((server) => `${server}__${operationName}`);
  const isDenied = (server: string, name: string): boolean => {
    const normalizedName = normalizeMcpSelectorSpelling(name);
    const normalizedServer = normalizeMcpSelectorSpelling(server);
    return !!disallowed?.some((rule) => {
      const normalizedRule = normalizeMcpSelectorSpelling(rule);
      return (
        normalizedRule === normalizedName ||
        normalizedRule === normalizedServer ||
        normalizedRule === 'mcp__*' ||
        normalizedRule === 'mcp__*__*' ||
        (normalizedRule.endsWith('*') &&
          normalizedName.startsWith(normalizedRule.slice(0, -1)))
      );
    });
  };
  return (
    names.some((name) => tools?.includes(name)) &&
    !servers.some((server, index) => isDenied(server, names[index]!))
  );
}

export interface PublicChildExtensionAgent {
  readonly configRevision: number;
  readonly bundleRef: ManagedSessionDurableRef;
  readonly pin: ManagedExtensionPin;
  readonly contributionsRef: ManagedSessionDurableRef;
  readonly agentName: string;
  readonly toolNames: readonly string[];
  readonly mcpGrants?: readonly PublicChildMcpGrant[];
}

export function parsePublicChildExtensionAgent(
  value: unknown,
): PublicChildExtensionAgent {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new ManagedSessionRecordError('Invalid extension agent descriptor.');
  const fields = value as Record<string, ManagedSessionJsonValue>;
  if (
    Object.keys(fields).sort().join(',') !==
      (Object.hasOwn(fields, 'mcpGrants')
        ? 'agentName,bundleRef,configRevision,contributionsRef,mcpGrants,pin,toolNames'
        : 'agentName,bundleRef,configRevision,contributionsRef,pin,toolNames') ||
    !Number.isSafeInteger(fields['configRevision']) ||
    Number(fields['configRevision']) < 1 ||
    typeof fields['agentName'] !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(fields['agentName']) ||
    !Array.isArray(fields['toolNames']) ||
    fields['toolNames'].length > 256 ||
    fields['toolNames'].some(
      (name) =>
        typeof name !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/u.test(name),
    ) ||
    new Set(fields['toolNames']).size !== fields['toolNames'].length
  )
    throw new ManagedSessionRecordError('Invalid extension agent descriptor.');
  const bundleRef = assertManagedSessionDurableRef(
    fields['bundleRef'],
    'extension agent bundle',
  );
  const contributionsRef = assertManagedSessionDurableRef(
    fields['contributionsRef'],
    'extension agent contributions',
  );
  if (
    bundleRef.kind !== 'managed-extension-config-bundle' ||
    bundleRef.schemaVersion !== 1 ||
    contributionsRef.kind !== 'managed-extension-contributions' ||
    contributionsRef.schemaVersion !== 1
  )
    throw new ManagedSessionRecordError('Invalid extension agent references.');
  let mcpGrants: PublicChildMcpGrant[] | undefined;
  if (Object.hasOwn(fields, 'mcpGrants')) {
    const grants = fields['mcpGrants'];
    if (!Array.isArray(grants) || !grants.length || grants.length > 256)
      throw new ManagedSessionRecordError('Invalid extension MCP grants.');
    const seen = new Set<string>();
    mcpGrants = grants.map((grant) => {
      if (
        !grant ||
        typeof grant !== 'object' ||
        Array.isArray(grant) ||
        Object.keys(grant).sort().join(',') !==
          'catalogRef,configurationId,definitionDigest,inputSchemaDigest,operationName,serverName' ||
        typeof grant['configurationId'] !== 'string' ||
        !/^[A-Za-z0-9._:-]{1,160}$/u.test(grant['configurationId']) ||
        typeof grant['serverName'] !== 'string' ||
        !/^[A-Za-z0-9_.-]{1,128}$/u.test(grant['serverName']) ||
        grant['serverName'].includes('__') ||
        typeof grant['operationName'] !== 'string' ||
        !/^[A-Za-z0-9_.-]{1,128}$/u.test(grant['operationName']) ||
        typeof grant['definitionDigest'] !== 'string' ||
        !/^[a-f0-9]{64}$/u.test(grant['definitionDigest']) ||
        typeof grant['inputSchemaDigest'] !== 'string' ||
        !/^[a-f0-9]{64}$/u.test(grant['inputSchemaDigest'])
      )
        throw new ManagedSessionRecordError('Invalid extension MCP grant.');
      const key = `${grant['serverName']}__${grant['operationName']}`;
      const catalogRef = assertManagedSessionDurableRef(
        grant['catalogRef'],
        'parent MCP catalog',
      );
      if (
        seen.has(key) ||
        catalogRef.kind !== 'managed-mcp-catalog' ||
        catalogRef.schemaVersion !== 1
      )
        throw new ManagedSessionRecordError(
          'Invalid extension MCP catalog binding.',
        );
      seen.add(key);
      return Object.freeze({
        configurationId: grant['configurationId'],
        serverName: grant['serverName'],
        operationName: grant['operationName'],
        definitionDigest: grant['definitionDigest'],
        inputSchemaDigest: grant['inputSchemaDigest'],
        catalogRef,
      });
    });
  }
  return Object.freeze({
    configRevision: fields['configRevision'] as number,
    bundleRef,
    pin: parseManagedExtensionPin(fields['pin']),
    contributionsRef,
    agentName: fields['agentName'],
    toolNames: Object.freeze([...(fields['toolNames'] as string[])]),
    ...(mcpGrants ? { mcpGrants: Object.freeze(mcpGrants) } : {}),
  });
}

export interface ChildLaunchEnvelope {
  readonly description: string;
  readonly prompt: string;
  readonly definition: DefinitionPin;
  readonly publicLaunch?: PublicChildLaunchSnapshot;
  /** The Shell environment of the Turn that launched the child. */
  readonly shellEnvironment?: ManagedShellEnvironment;
}

function parsePublicChildLaunch(value: unknown): PublicChildLaunchSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ManagedSessionRecordError(
      'Invalid public child launch snapshot.',
    );
  }
  const fields = value as Record<string, unknown>;
  if (
    Object.keys(fields).sort().join(',') !==
      (fields['version'] === 2
        ? 'approvalMode,approvalRevision,extensionAgent,modelId,modelRevision,modelRoute,skillsRef,sourcePromptId,version'
        : 'approvalMode,approvalRevision,modelId,modelRevision,modelRoute,skillsRef,sourcePromptId,version') ||
    (fields['version'] !== 1 && fields['version'] !== 2) ||
    typeof fields['sourcePromptId'] !== 'string' ||
    !fields['sourcePromptId'].trim() ||
    fields['sourcePromptId'].length > 144 ||
    typeof fields['approvalMode'] !== 'string' ||
    !['default', 'auto-edit', 'yolo'].includes(fields['approvalMode']) ||
    typeof fields['modelId'] !== 'string' ||
    !fields['modelId'].trim() ||
    fields['modelId'].length > 128 ||
    !Number.isSafeInteger(fields['approvalRevision']) ||
    (fields['approvalRevision'] as number) < 0 ||
    !Number.isSafeInteger(fields['modelRevision']) ||
    (fields['modelRevision'] as number) < 0
  ) {
    throw new ManagedSessionRecordError(
      'Invalid public child launch snapshot.',
    );
  }
  parsePublicChildModelRoute(fields['modelRoute']);
  if (fields['version'] === 2)
    parsePublicChildExtensionAgent(fields['extensionAgent']);
  if (fields['skillsRef'] !== null) {
    const ref = assertManagedSessionDurableRef(
      fields['skillsRef'] as ManagedSessionJsonValue,
      'child Skills',
    );
    if (ref.kind !== 'managed-agent-skills' || ref.schemaVersion !== 1) {
      throw new ManagedSessionRecordError(
        'Invalid public child Skills snapshot.',
      );
    }
  }
  return Object.freeze({ ...fields }) as unknown as PublicChildLaunchSnapshot;
}

/**
 * The `inputRef` content of a `workflow` launch (#13803 decision 3): the
 * workflow to run and its arguments, as the sibling closed shape of
 * {@link ChildLaunchEnvelope}. The pin repeats the record's `run.definition`
 * by construction — one computation site feeds both — and the script bytes
 * it digests are the bytes the child executes.
 */
export interface WorkflowLaunchEnvelope {
  readonly definition: DefinitionPin;
  /** The deterministic JS body the ordinary path's inline mode runs. */
  readonly script: string;
  /** The structured value bound to the script's `args` global; null when absent. */
  readonly args: unknown;
  readonly shellEnvironment?: ManagedShellEnvironment;
}

/**
 * The `inputRef` content: the launch input a child Session's first turn
 * receives, bounded JSON. Defined at commit time and immutable for the
 * whole chain, so the bytes here are the chain's only launch evidence.
 */
export function encodeChildLaunchEnvelope(
  envelope: ChildLaunchEnvelope,
): Buffer {
  if (
    Buffer.byteLength(envelope.description, 'utf8') >
    MANAGED_CHILD_LIMITS.maxDescriptionBytes
  ) {
    throw new ManagedSessionRecordError(
      `Child launch description exceeds ${MANAGED_CHILD_LIMITS.maxDescriptionBytes} bytes (byte_limit).`,
    );
  }
  const bytes = Buffer.from(
    JSON.stringify({
      description: envelope.description,
      prompt: envelope.prompt,
      definition: envelope.definition,
      ...(envelope.publicLaunch === undefined
        ? {}
        : {
            publicLaunch: parsePublicChildLaunch(envelope.publicLaunch),
          }),
      ...(envelope.shellEnvironment === undefined
        ? {}
        : { shellEnvironment: envelope.shellEnvironment }),
    }),
    'utf8',
  );
  if (bytes.byteLength > MANAGED_CHILD_LIMITS.maxEnvelopeBytes) {
    throw new ManagedSessionRecordError(
      `Child launch envelope exceeds ${MANAGED_CHILD_LIMITS.maxEnvelopeBytes} bytes (byte_limit).`,
    );
  }
  return bytes;
}

/** Decodes one launch envelope, as the child Session's creation reads it. */
export function decodeChildLaunchEnvelope(bytes: Buffer): ChildLaunchEnvelope {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new ManagedSessionRecordError('Child launch envelope must be JSON.');
  }
  if (
    typeof value !== 'object' ||
    value === null ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    throw new ManagedSessionRecordError(
      'Child launch envelope must be a JSON object.',
    );
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => key !== 'publicLaunch' && key !== 'shellEnvironment')
    .sort();
  if (keys.join(',') !== 'definition,description,prompt') {
    throw new ManagedSessionRecordError(
      'Child launch envelope must have exactly description, prompt and definition.',
    );
  }
  if (
    typeof record['description'] !== 'string' ||
    typeof record['prompt'] !== 'string'
  ) {
    throw new ManagedSessionRecordError(
      'Child launch description and prompt must be text.',
    );
  }
  const definition = record['definition'];
  if (
    typeof definition !== 'object' ||
    definition === null ||
    typeof (definition as Record<string, unknown>)['definitionId'] !==
      'string' ||
    typeof (definition as Record<string, unknown>)['definitionRevision'] !==
      'number' ||
    typeof (definition as Record<string, unknown>)['definitionDigest'] !==
      'string'
  ) {
    throw new ManagedSessionRecordError(
      'Child launch definition must pin an id, a revision and a digest.',
    );
  }
  return Object.freeze({
    description: record['description'],
    prompt: record['prompt'],
    definition: Object.freeze({ ...(definition as DefinitionPin) }),
    ...(record['publicLaunch'] === undefined
      ? {}
      : {
          publicLaunch: parsePublicChildLaunch(record['publicLaunch']),
        }),
    ...(record['shellEnvironment'] === undefined
      ? {}
      : {
          shellEnvironment: parseManagedShellEnvironment(
            record['shellEnvironment'],
          ),
        }),
  });
}

/**
 * Encodes one workflow launch envelope: defined at commit time and immutable
 * for the whole chain, so the bytes here are the chain's only launch evidence.
 */
export function encodeWorkflowLaunchEnvelope(
  envelope: WorkflowLaunchEnvelope,
): Buffer {
  let serialized: string;
  try {
    serialized = JSON.stringify(
      {
        definition: envelope.definition,
        script: envelope.script,
        args: envelope.args ?? null,
        shellEnvironment: envelope.shellEnvironment,
      },
      // JSON.stringify silently DROPS function- and symbol-valued members
      // and rewrites a non-finite number as null instead of throwing;
      // without this replacer the encoder could emit bytes its own decoder
      // refuses, or (worse) launch evidence that carries other arguments
      // than the caller passed.
      (_key, value: unknown) => {
        if (
          typeof value === 'function' ||
          typeof value === 'symbol' ||
          (typeof value === 'number' && !Number.isFinite(value))
        ) {
          throw new ManagedSessionRecordError(
            'Workflow launch arguments must be JSON values (byte_limit).',
          );
        }
        return value;
      },
    );
  } catch (cause) {
    if (cause instanceof ManagedSessionRecordError) {
      throw cause;
    }
    throw new ManagedSessionRecordError(
      'Workflow launch arguments must be JSON-serializable (byte_limit).',
    );
  }
  const bytes = Buffer.from(serialized, 'utf8');
  if (bytes.byteLength > MANAGED_CHILD_LIMITS.maxEnvelopeBytes) {
    throw new ManagedSessionRecordError(
      `Workflow launch envelope exceeds ${MANAGED_CHILD_LIMITS.maxEnvelopeBytes} bytes (byte_limit).`,
    );
  }
  return bytes;
}

/**
 * Decodes one workflow launch envelope, as the child Session's creation
 * reads it. Consumers branch on the record kind, never on the envelope's
 * shape: this closed shape answers exactly `kind: "workflow"` records.
 */
export function decodeWorkflowLaunchEnvelope(
  bytes: Buffer,
): WorkflowLaunchEnvelope {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new ManagedSessionRecordError(
      'Workflow launch envelope must be JSON.',
    );
  }
  if (
    typeof value !== 'object' ||
    value === null ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    throw new ManagedSessionRecordError(
      'Workflow launch envelope must be a JSON object.',
    );
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => key !== 'shellEnvironment')
    .sort();
  if (keys.join(',') !== 'args,definition,script') {
    throw new ManagedSessionRecordError(
      'Workflow launch envelope must have exactly definition, script and args.',
    );
  }
  // The record layer's pin parser, so the envelope cannot widen a pin the
  // run record itself would refuse.
  const definition = parseDefinitionPin(
    record['definition'],
    'Workflow launch definition',
  );
  if (typeof record['script'] !== 'string' || record['script'].length === 0) {
    throw new ManagedSessionRecordError(
      'Workflow launch script must be non-empty text.',
    );
  }
  return Object.freeze({
    definition,
    script: record['script'],
    args: record['args'] as unknown,
    ...(record['shellEnvironment'] === undefined
      ? {}
      : {
          shellEnvironment: parseManagedShellEnvironment(
            record['shellEnvironment'],
          ),
        }),
  });
}

/** The reason a launch admission refuses, in the H0b quota vocabulary. */
export type ChildAdmissionRefusal =
  | 'closing'
  | 'depth_limit'
  | 'count_limit'
  | 'budget_exhausted'
  | 'byte_limit'
  | 'workspace_mode'
  | 'definition_scope';

/** What a launch admission answers: the refusal, or the admitted inputs. */
export type ChildAdmission =
  | { readonly admitted: true }
  | { readonly admitted: false; readonly reason: ChildAdmissionRefusal };

/** The launch checks that run before any record commits. */
export function admitChildLaunch(params: {
  readonly closing: boolean;
  readonly depth: number;
  readonly activeInScope: number;
  /** Every child Session run this scope ever committed, ended or not. */
  readonly launchedInScope: number;
  readonly envelopeBytes: number;
  readonly workspaceMode: ChildWorkspaceMode;
  /** The control plane serves child Workspaces, so `worktree` can run. */
  readonly childWorkspaces: boolean;
  /**
   * The control plane also serves read-only snapshots, so `snapshot` can
   * run; it counts only beside `childWorkspaces`.
   */
  readonly childSnapshots: boolean;
  readonly sameDefinition: boolean;
}): ChildAdmission {
  if (params.closing) return { admitted: false, reason: 'closing' };
  if (
    !MANAGED_CHILD_ADMITTED_WORKSPACE_MODES.includes(params.workspaceMode) ||
    (params.workspaceMode === 'worktree' && !params.childWorkspaces) ||
    (params.workspaceMode === 'snapshot' &&
      !(params.childWorkspaces && params.childSnapshots))
  ) {
    return { admitted: false, reason: 'workspace_mode' };
  }
  if (!params.sameDefinition) {
    return { admitted: false, reason: 'definition_scope' };
  }
  if (params.depth > MANAGED_CHILD_LIMITS.maxDepth) {
    return { admitted: false, reason: 'depth_limit' };
  }
  // The spent budget never recovers, so it is reported ahead of the
  // concurrency cap, which a later launch may find cleared.
  if (params.launchedInScope >= MANAGED_CHILD_LIMITS.maxLaunchesPerScope) {
    return { admitted: false, reason: 'budget_exhausted' };
  }
  if (params.activeInScope >= MANAGED_CHILD_LIMITS.maxActivePerScope) {
    return { admitted: false, reason: 'count_limit' };
  }
  if (params.envelopeBytes > MANAGED_CHILD_LIMITS.maxEnvelopeBytes) {
    return { admitted: false, reason: 'byte_limit' };
  }
  return { admitted: true };
}

export interface ChildRunBinding {
  readonly runtimeBindingId: string;
  /** Decimal text, so a 64-bit value never passes through Number. */
  readonly generation: string;
}

/** Revision 1 (`startChildRun`): the launch intent before any side effect. */
export function childLaunchBody(params: {
  readonly childRunId: string;
  readonly ownerScopeId: string;
  readonly rootSessionId: string;
  readonly completion: ChildCompletion;
  readonly inputRef: ManagedSessionDurableRef;
  readonly workspaceMode: ChildWorkspaceMode;
  readonly workingDirectory: string;
  readonly executionCallId: string;
  readonly definition: DefinitionPin;
}): ChildAgentRun {
  return Object.freeze({
    kind: 'child_agent',
    childRunId: params.childRunId,
    ownerScopeId: params.ownerScopeId,
    rootSessionId: params.rootSessionId,
    depth: 1,
    completion: params.completion,
    inputRef: params.inputRef,
    workspaceMode: params.workspaceMode,
    workingDirectory: params.workingDirectory,
    childSessionId: null,
    predecessorChildRunId: null,
    resultVersion: 1,
    resultRef: null,
    terminalReceiptRef: null,
    stopReason: null,
    stopRequested: false,
    run: Object.freeze({
      state: 'admitted',
      reason: null,
      definition: Object.freeze({ ...params.definition }),
      executionCallId: params.executionCallId,
      effectId: null,
      dispatchId: null,
      deliveryId: null,
      execution: 'intent',
      runtime: null,
      delivery: Object.freeze({ target: 'session', state: 'planned' }),
    }),
  });
}

/**
 * Revision 1 (`startChildRun` of a `workflow` launch): the launch intent
 * before any side effect. Structurally identical to {@link childLaunchBody}
 * except the kind and the pin's presence from this opening revision — the
 * contract refuses a workflow chain whose first revision lacks the pin
 * (#13803 K3, H4c's parse rule), so the builder takes the pin the admission
 * computed from the exact script bytes the envelope carries.
 */
export function workflowLaunchBody(params: {
  readonly childRunId: string;
  readonly ownerScopeId: string;
  readonly rootSessionId: string;
  readonly completion: ChildCompletion;
  readonly inputRef: ManagedSessionDurableRef;
  readonly workingDirectory: string;
  readonly executionCallId: string;
  readonly definition: DefinitionPin;
}): WorkflowRun {
  return Object.freeze({
    ...childLaunchBody({ ...params, workspaceMode: 'shared' }),
    kind: 'workflow',
  });
}

/**
 * `continueChildRun` (H4d): the launch intent of a new run that continues a
 * completed one. It keeps the predecessor's kind, scope, tree, workspace and
 * definition — the commit-time rules refuse anything else — and carries its
 * own launch input, the continuation's first prompt. A completed predecessor
 * was dispatched, so it carries its definition pin. The producer still owes
 * the launch admission (closing, quotas) before it commits.
 */
export function childContinuationBody(
  predecessor: ChildSessionRun,
  params: {
    readonly childRunId: string;
    readonly completion: ChildCompletion;
    readonly inputRef: ManagedSessionDurableRef;
    readonly executionCallId: string;
  },
): ChildSessionRun {
  const launch = childLaunchBody({
    childRunId: params.childRunId,
    ownerScopeId: predecessor.ownerScopeId,
    rootSessionId: predecessor.rootSessionId,
    completion: params.completion,
    inputRef: params.inputRef,
    workspaceMode: predecessor.workspaceMode,
    workingDirectory: predecessor.workingDirectory,
    executionCallId: params.executionCallId,
    definition: predecessor.run.definition!,
  });
  return Object.freeze({
    ...launch,
    kind: predecessor.kind,
    depth: predecessor.depth,
    predecessorChildRunId: predecessor.childRunId,
  });
}

/** Revision 2: the control plane admitted the idempotent creation. */
export function childDispatchBody(
  previous: ChildSessionRun,
  params: { readonly dispatchId: string; readonly runtime: ChildRunBinding },
): ChildSessionRun {
  return Object.freeze({
    ...previous,
    run: Object.freeze({
      ...previous.run,
      state: 'running',
      dispatchId: params.dispatchId,
      execution: 'dispatch_started',
      runtime: Object.freeze({ ...params.runtime }),
    }),
  });
}

/** Revision 3: the child Session's Harness is confirmed live. */
export function childAttachBody(
  previous: ChildSessionRun,
  params: { readonly childSessionId: string },
): ChildSessionRun {
  return Object.freeze({
    ...previous,
    childSessionId: params.childSessionId,
    run: Object.freeze({
      ...previous.run,
      execution: 'running_attached',
    }),
  });
}

/** `commitChildResult`: the unique logical terminal result, with the
 * parent-held copies and the delivery handed to accepting in one step. */
export function childSettleCompletedBody<Run extends AcceptedResultRun>(
  previous: Run,
  params: {
    readonly resultRef: ManagedSessionDurableRef;
    readonly terminalReceiptRef: ManagedSessionDurableRef;
  },
): Run {
  const next: Run = {
    ...previous,
    stopReason: 'completed',
    resultRef: params.resultRef,
    terminalReceiptRef: params.terminalReceiptRef,
    run: Object.freeze({
      ...previous.run,
      state: 'settled',
      execution: 'settled',
      delivery: Object.freeze({ target: 'session', state: 'accepting' }),
    }),
  };
  return Object.freeze(next);
}

/** Whether a settlement's naming of the minted Session is replay-safe:
 * the same id restates, a different one conflicts, never overwrites. */
function adoptChildSessionId(
  previous: ChildSessionRun,
  childSessionId: string | undefined,
  verb: string,
): string | null {
  if (childSessionId === undefined) return previous.childSessionId;
  if (
    previous.childSessionId !== null &&
    previous.childSessionId !== childSessionId
  ) {
    throw new ManagedSessionRecordError(
      `Child run ${verb} cannot rename the Session it already named.`,
    );
  }
  return childSessionId;
}

/** A proven failure; a pre-creation failure lands on not_started_proven.
 * `quota_exceeded` must carry its quota reason; the other failures carry
 * none. A never-started settlement may name the Session the creation
 * minted — the lineage is what the close cascade and the relay owe their
 * close admissions to, and an unnamed mint would orphan it. */
export function childFailBody(
  previous: ChildSessionRun,
  params: {
    readonly stopReason: Extract<
      ChildAgentStopReason,
      'creation_failed' | 'child_failed' | 'quota_exceeded'
    >;
    readonly reason: ChildSessionRun['run']['reason'];
    readonly started: boolean;
    readonly childSessionId?: string;
  },
): ChildSessionRun {
  return Object.freeze({
    ...previous,
    stopReason: params.stopReason,
    childSessionId: adoptChildSessionId(
      previous,
      params.childSessionId,
      'failure',
    ),
    run: Object.freeze({
      ...previous.run,
      state: 'failed',
      reason: params.reason,
      execution: params.started ? 'settled' : 'not_started_proven',
      delivery: Object.freeze({ target: 'session', state: 'cancelled' }),
    }),
  });
}

/** A stop was requested of the owner; set once, never cleared. */
export function childStopRequestedBody<Run extends AcceptedResultRun>(
  previous: Run,
): Run {
  const next: Run = { ...previous, stopRequested: true };
  return Object.freeze(next);
}

/**
 * `cancelChildRun`/`closeChildScope` settlement: the request was honored.
 * The stop request folds in (it may only ever be set, and the successorship
 * keeps earlier requests); a request the cascade wants durable early still
 * rides the separate {@link childStopRequestedBody} revision.
 */
export function childCancelBody(
  previous: ChildSessionRun,
  params: { readonly started: boolean; readonly childSessionId?: string },
): ChildSessionRun {
  return Object.freeze({
    ...previous,
    stopReason: 'stop_requested',
    stopRequested: true,
    childSessionId: adoptChildSessionId(
      previous,
      params.childSessionId,
      'close',
    ),
    run: Object.freeze({
      ...previous.run,
      state: 'cancelled',
      execution: params.started ? 'settled' : 'not_started_proven',
      delivery: Object.freeze({ target: 'session', state: 'cancelled' }),
    }),
  });
}

/**
 * #14387: the recovery-blocked settlement — the Harness generation running
 * this child was lost and its execution's outcome stays unwitnessed (the
 * workflow kind's in-process work leaves no witness on a new generation).
 * The run is blocked, never ended: no stop reason, the delivery is not
 * cancelled, and the execution stays provably unknown so a later revision
 * could still settle the run if evidence ever arrived.
 */
export function childRecoveryBlockedBody(
  previous: ChildSessionRun,
  params: {
    readonly reason: ChildSessionRun['run']['reason'];
    readonly childSessionId?: string;
  },
): ChildSessionRun {
  return Object.freeze({
    ...previous,
    childSessionId: adoptChildSessionId(
      previous,
      params.childSessionId,
      'recovery_blocked',
    ),
    run: Object.freeze({
      ...previous.run,
      state: 'recovery_blocked',
      reason: params.reason,
      execution: 'outcome_unknown',
    }),
  });
}

/** One delivery step on an ended run: accepting → accepted → consumed, or
 * a pre-acceptance step into unknown (the relay's retry vocabulary). */
export function childDeliveryBody<Run extends AcceptedResultRun>(
  previous: Run,
  state: 'accepted' | 'consumed' | 'unknown',
): Run {
  const next: Run = {
    ...previous,
    run: Object.freeze({
      ...previous.run,
      delivery: Object.freeze({ target: 'session', state }),
    }),
  };
  return Object.freeze(next);
}

/** `acceptChildResult` revision 1: the settled, already-accepted receipt. */
export function childAcceptanceBody(
  child: AcceptedResultRun,
  params: {
    readonly contentRef: ManagedSessionDurableRef;
    readonly terminalReceiptRef: ManagedSessionDurableRef;
  },
): ChildAcceptance {
  return Object.freeze({
    childRunId: child.childRunId,
    parentScopeId: child.ownerScopeId,
    parentExecutionCallId:
      child.completion === 'tool' ? child.run.executionCallId : null,
    resultVersion: child.resultVersion,
    contentRef: params.contentRef,
    contentDigest: params.contentRef.digest,
    terminalReceiptRef: params.terminalReceiptRef,
    run: Object.freeze({
      state: 'settled',
      reason: null,
      definition: null,
      executionCallId: null,
      effectId: null,
      dispatchId: null,
      deliveryId: null,
      execution: null,
      runtime: null,
      delivery: Object.freeze({ target: 'session', state: 'accepted' }),
    }),
  });
}

/** The acceptance's only successor: the consumption of the original. */
export function childAcceptanceConsumedBody(
  previous: ChildAcceptance,
): ChildAcceptance {
  return Object.freeze({
    ...previous,
    run: Object.freeze({
      ...previous.run,
      delivery: Object.freeze({ target: 'session', state: 'consumed' }),
    }),
  });
}
