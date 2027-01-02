/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SetSessionModelRequest } from '@agentclientprotocol/sdk';
import {
  SESSION_INITIAL_CWD_META_KEY,
  SESSION_MODEL_PERSIST_DEFAULT_META_KEY,
} from '@qwen-code/acp-bridge/bridgeTypes';
import type { Application, RequestHandler } from 'express';
import type { ChannelFactory } from '@qwen-code/acp-bridge/channel';
import {
  executionSandboxPolicyBinding,
  InvalidExecutionSandboxConfigError,
  readOperatorSandboxSettings,
  SERVE_EXECUTION_SANDBOX_BINDING_ENV,
  validateExecutionSandboxSelection,
  type ExecutionSandboxSettings,
} from '@qwen-code/settings/config/execution-sandbox-settings.js';
import { readSshWorkspace } from '../support/serve/ssh-workspace-store.js';
import type { ExtraWsRoute } from '../acp-http/index.js';
import type { ServeOptions } from '../types.js';

export const SANDBOX_UNSUPPORTED_OPERATION_MESSAGE =
  'This operation is unavailable with tools.executionSandbox.';

export const SANDBOX_WEB_TERMINAL_MESSAGE =
  'Web terminals are unavailable with tools.executionSandbox.';

export const SANDBOX_DELEGATED_WRITE_MESSAGE =
  'Delegated ACP file writes are disabled with tools.executionSandbox.';

const QWEN_METHOD_NS = '_qwen/';

const SANDBOX_ACP_METHODS = new Set<string>([
  'initialize',
  'authenticate',
  'session/new',
  'session/load',
  'session/resume',
  'session/list',
  'session/close',
  'session/cancel',
  'session/prompt',
  'session/permission',
  'session/set_config_option',
  'session/set_mode',
  'session/set_model',
  ...[
    'session/heartbeat',
    'session/context',
    'session/supported_commands',
    'session/update_metadata',
    'session/update_organization',
    'session/recap',
    'session/btw',
    'session/detach',
    'session/context_usage',
    'session/tasks',
    'session/task_runtime',
    'session/tasks/cancel',
    'session/agents',
    'session/agent_trace',
    'session/attachments',
    'session/artifacts',
    'workspace/session_groups/list',
    'workspace/session_groups/create',
    'workspace/session_groups/update',
    'workspace/session_groups/delete',
    'workspace/trust',
    'workspace/providers',
    'workspace/tools',
    'workspace/permissions',
    'workspace/auth/status',
    'workspace/auth/device_flow/start',
    'workspace/auth/device_flow/get',
    'workspace/auth/device_flow/cancel',
    'file/read',
    'file/read_bytes',
    'file/stat',
    'file/list',
    'file/glob',
    'sessions/delete',
    'sessions/archive',
    'sessions/unarchive',
  ].map((method) => `${QWEN_METHOD_NS}${method}`),
]);

const SEG = '[^/]+';

const SANDBOX_ALLOWED_GET_PATTERNS: readonly RegExp[] = [
  /^\/health$/,
  /^\/capabilities$/,
  /^\/brand$/,
  /^\/daemon\/status$/,
  /^\/daemon\/logs$/,
  /^\/daemon\/model-health$/,
  /^\/usage\/dashboard$/,
  /^\/acp$/,
  new RegExp(`^/workspaces/${SEG}/acp$`),
  /^\/events\/multiplex$/,
  new RegExp(`^/session/${SEG}/events$`),
  /^\/workspace\/auth\/status$/,
  /^\/workspace\/auth\/providers$/,
  new RegExp(`^/workspace/auth/device-flow/${SEG}$`),
  /^\/auth\/subscription$/,
  new RegExp(`^/auth/subscription/flows/${SEG}$`),
  /^\/workspace\/models$/,
  new RegExp(`^/workspaces/${SEG}/models$`),
  /^\/workspace\/image-models$/,
  new RegExp(`^/workspaces/${SEG}/image-models$`),
  /^\/workspace\/model-preferences$/,
  new RegExp(`^/workspaces/${SEG}/model-preferences$`),
  /^\/workspace\/acp\/status$/,
  /^\/workspace\/runtime\/status$/,
  new RegExp(`^/workspaces/${SEG}/runtime/status$`),
  /^\/workspaces\/runtime-stop-options$/,
  /^\/workspace\/tools$/,
  new RegExp(`^/workspaces/${SEG}/tools$`),
  /^\/workspace\/providers$/,
  new RegExp(`^/workspaces/${SEG}/providers$`),
  /^\/workspace\/env$/,
  /^\/workspace\/preflight$/,
  /^\/workspace\/settings$/,
  new RegExp(`^/workspaces/${SEG}/settings$`),
  /^\/workspace\/trust$/,
  new RegExp(`^/workspaces/${SEG}/trust$`),
  /^\/workspace\/permissions$/,
  new RegExp(`^/workspaces/${SEG}/permissions$`),
  /^\/workspace\/input-history$/,
  new RegExp(`^/workspaces/${SEG}/input-history$`),
  /^\/file(?:\/bytes)?$/,
  /^\/(?:stat|list|glob)$/,
  new RegExp(`^/workspaces/${SEG}/file(?:/bytes)?$`),
  new RegExp(`^/workspaces/${SEG}/(?:stat|list|glob)$`),
  new RegExp(`^/workspace/${SEG}/sessions(?:/search)?$`),
  new RegExp(`^/workspace/${SEG}/session-info$`),
  new RegExp(`^/workspace/${SEG}/session-groups$`),
  new RegExp(`^/workspaces/${SEG}/sessions(?:/search|/live-state)?$`),
  new RegExp(`^/workspaces/${SEG}/session-info$`),
  new RegExp(`^/workspaces/${SEG}/session-groups$`),
  new RegExp(
    `^/session/${SEG}/(?:status|context|context-usage|stats|supported-commands|tasks|agents|agent-trace|attachments|artifacts|mid-turn-messages|pending-prompts|message-groups|export|transcript|turn-index)$`,
  ),
  new RegExp(`^/session/${SEG}/tasks/${SEG}/runtime$`),
  new RegExp(`^/session/${SEG}/subagents/${SEG}$`),
  new RegExp(`^/session/${SEG}/attachments/${SEG}$`),
  new RegExp(`^/session/${SEG}/artifacts/${SEG}/content$`),
  new RegExp(`^/session/${SEG}/turns/${SEG}$`),
  new RegExp(`^/session/${SEG}/title/history$`),
  new RegExp(
    `^/workspaces/${SEG}/session/${SEG}/(?:export|archive/export|transcript|tool-calls|turn-index|title/history)$`,
  ),
];

const SANDBOX_ALLOWED_POST_PATTERNS: readonly RegExp[] = [
  /^\/acp$/,
  new RegExp(`^/workspaces/${SEG}/acp$`),
  new RegExp(`^/permission/${SEG}$`),
  new RegExp(`^/session/${SEG}/permission/${SEG}$`),
  new RegExp(`^/events/multiplex/${SEG}/subscriptions$`),
  /^\/workspace\/acp\/preheat$/,
  /^\/workspace\/runtime\/ensure$/,
  new RegExp(`^/workspaces/${SEG}/runtime/(?:ensure|stop)$`),
  /^\/workspace\/input-history$/,
  new RegExp(`^/workspaces/${SEG}/input-history$`),
  /^\/workspace\/auth\/device-flow$/,
  /^\/auth\/subscription\/(?:flows|userinfo|revoke|model)$/,
  new RegExp(`^/workspaces/${SEG}/auth/subscription$`),
  /^\/daemon\/model-health\/provider$/,
  /^\/session$/,
  new RegExp(
    `^/session/${SEG}/(?:load|resume|prompt|cancel|retry-now|heartbeat|detach|model|approval-mode|config-option|language|feedback|recap|btw|btw/stream|mid-turn-message|mid-turn-messages/send-now|mid-turn-messages/reorder|messages/delete|compact|title/suggest|turn-chapter-title|continue|attachments|attachment-uploads)$`,
  ),
  new RegExp(`^/session/${SEG}/tasks/${SEG}/cancel$`),
  new RegExp(`^/session/${SEG}/subagents/${SEG}/cancel$`),
  new RegExp(`^/session/${SEG}/attachment-uploads/${SEG}/(?:chunks|complete)$`),
  new RegExp(`^/workspaces/${SEG}/session/${SEG}/(?:compact|title/suggest)$`),
  /^\/sessions\/(?:catalog|search\/stream|delete|archive|unarchive|live-state|recovery|recovery\/continue)$/,
  new RegExp(`^/workspaces/${SEG}/sessions/(?:delete|archive|unarchive)$`),
  new RegExp(`^/workspace/${SEG}/session-groups$`),
  new RegExp(`^/workspaces/${SEG}/session-groups$`),
];

const SANDBOX_ALLOWED_PUT_PATTERNS: readonly RegExp[] = [
  new RegExp(`^/session/${SEG}/bookmarks/${SEG}$`),
  new RegExp(`^/workspaces/${SEG}/session/${SEG}/bookmarks/${SEG}$`),
];

const SANDBOX_ALLOWED_PATCH_PATTERNS: readonly RegExp[] = [
  /^\/workspace\/input-history$/,
  new RegExp(`^/workspaces/${SEG}/input-history$`),
  new RegExp(`^/session/${SEG}/(?:metadata|organization)$`),
  new RegExp(`^/workspaces/${SEG}/session/${SEG}/(?:metadata|organization)$`),
  new RegExp(`^/workspace/${SEG}/session-groups/${SEG}$`),
  new RegExp(`^/workspaces/${SEG}/session-groups/${SEG}$`),
];

const SANDBOX_ALLOWED_DELETE_PATTERNS: readonly RegExp[] = [
  /^\/acp$/,
  new RegExp(`^/workspaces/${SEG}/acp$`),
  new RegExp(`^/events/multiplex/${SEG}/subscriptions/${SEG}$`),
  new RegExp(`^/workspace/auth/device-flow/${SEG}$`),
  new RegExp(`^/auth/subscription/flows/${SEG}$`),
  /^\/workspace\/input-history$/,
  new RegExp(`^/workspaces/${SEG}/input-history$`),
  new RegExp(`^/session/${SEG}$`),
  new RegExp(`^/session/${SEG}/btw/stream/${SEG}$`),
  new RegExp(`^/session/${SEG}/mid-turn-messages/${SEG}$`),
  new RegExp(`^/session/${SEG}/pending-prompts/${SEG}$`),
  new RegExp(`^/session/${SEG}/attachments/${SEG}$`),
  new RegExp(`^/session/${SEG}/attachment-uploads/${SEG}$`),
  new RegExp(`^/session/${SEG}/bookmarks/${SEG}$`),
  new RegExp(`^/workspaces/${SEG}/session/${SEG}/bookmarks/${SEG}$`),
  new RegExp(`^/workspace/${SEG}/session-groups/${SEG}$`),
  new RegExp(`^/workspaces/${SEG}/session-groups/${SEG}$`),
];

function normalizePath(rawPath: string): string {
  if (rawPath.length > 1 && rawPath.endsWith('/')) {
    return rawPath.slice(0, -1);
  }
  return rawPath;
}

export function isServeExecutionSandboxHttpRequestAllowed(
  method: string,
  rawPath: string,
): boolean {
  const upperMethod = method.toUpperCase();
  if (upperMethod === 'OPTIONS') return true;
  const reqPath = normalizePath(rawPath);
  let patterns: readonly RegExp[] | undefined;
  if (upperMethod === 'GET' || upperMethod === 'HEAD') {
    patterns = SANDBOX_ALLOWED_GET_PATTERNS;
  } else if (upperMethod === 'POST') {
    patterns = SANDBOX_ALLOWED_POST_PATTERNS;
  } else if (upperMethod === 'PUT') {
    patterns = SANDBOX_ALLOWED_PUT_PATTERNS;
  } else if (upperMethod === 'PATCH') {
    patterns = SANDBOX_ALLOWED_PATCH_PATTERNS;
  } else if (upperMethod === 'DELETE') {
    patterns = SANDBOX_ALLOWED_DELETE_PATTERNS;
  }
  return patterns !== undefined && patterns.some((re) => re.test(reqPath));
}

export function isServeSandboxAcpMethodAllowed(method: string): boolean {
  return SANDBOX_ACP_METHODS.has(method);
}

/** Keep the bridge from announcing a settings change for an in-memory switch. */
export function sessionModelRequest(
  sandbox: ExecutionSandboxSettings | undefined,
  sessionId: string,
  modelId: string,
  body: Record<string, unknown> = {},
): SetSessionModelRequest {
  const request: SetSessionModelRequest = { ...body, sessionId, modelId };
  if (sandbox) {
    request._meta = {
      ...request._meta,
      [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: false,
    };
  }
  return request;
}

export function getServeSandboxAcpRejection(
  executionSandbox: ExecutionSandboxSettings | undefined,
  method: string,
  params: Record<string, unknown>,
  hasId: boolean,
): string | undefined {
  if (!executionSandbox) return undefined;
  if (!isServeSandboxAcpMethodAllowed(method)) {
    return SANDBOX_UNSUPPORTED_OPERATION_MESSAGE;
  }
  if (
    hasId &&
    (method === 'session/new' ||
      method === 'session/load' ||
      method === 'session/resume')
  ) {
    return getServeSandboxSessionRequestError(params);
  }
  return undefined;
}

export function installServeExecutionSandboxMiddleware(
  app: Application,
  executionSandbox: ExecutionSandboxSettings | undefined,
): void {
  if (!executionSandbox) return;
  const guard: RequestHandler = (req, res, next) => {
    if (isServeExecutionSandboxHttpRequestAllowed(req.method, req.path)) {
      next();
      return;
    }
    res.status(400).json({
      error: SANDBOX_UNSUPPORTED_OPERATION_MESSAGE,
      code: 'unsupported_operation',
    });
  };
  app.use(guard);
}

export function applyServeSandboxWsRoutes(
  sandboxed: boolean,
  routes: readonly ExtraWsRoute[],
): ExtraWsRoute[] {
  if (!sandboxed) return [...routes];
  return routes
    .filter((route) => route.path !== '/voice/stream')
    .map((route) =>
      route.path === '/terminal'
        ? ({
            path: '/terminal',
            bypassPrimaryDrain: true,
            onConnection: (ws) => {
              ws.close(4003, SANDBOX_WEB_TERMINAL_MESSAGE);
            },
          } satisfies ExtraWsRoute)
        : route,
    );
}

export interface ServeExecutionSandboxStartupCheckOptions {
  managedLocalWeb?: boolean;
  managedLocalFrontdoor?: boolean;
  lspEnabled?: boolean;
  sshWorkspace?: boolean;
  localControl?: boolean;
  agentHostJoin?: boolean;
}

export type ServeExecutionSandboxStartupOpts = Partial<
  Pick<
    ServeOptions,
    | 'profile'
    | 'experimentalLsp'
    | 'experimentalPairedEngines'
    | 'externalToolGuard'
    | 'clientMcpOverWs'
    | 'cdpTunnelOverWs'
    | 'enableSessionShell'
    | 'channelSelection'
    | 'standbyOnly'
    | 'standbyPoolSize'
    | 'standbyReplenish'
  >
>;

export function assertServeExecutionSandboxStartupAllowed(
  opts: ServeExecutionSandboxStartupOpts,
  extra: ServeExecutionSandboxStartupCheckOptions = {},
): void {
  const unsupported: string[] = [];
  if (opts.profile === 'hosted-harness') {
    unsupported.push('hosted-harness profile');
  }
  if (extra.managedLocalWeb || extra.managedLocalFrontdoor) {
    unsupported.push('managed local web/frontdoor');
  }
  if (opts.experimentalPairedEngines === true) {
    unsupported.push('managed/paired execution engines');
  }
  if (opts.externalToolGuard?.mode === 'required') {
    unsupported.push('required external tool guard');
  }
  if (opts.experimentalLsp === true || extra.lspEnabled === true) {
    unsupported.push('LSP');
  }
  if (opts.clientMcpOverWs === true || opts.cdpTunnelOverWs === true) {
    unsupported.push('client MCP or CDP tunnel');
  }
  if (opts.enableSessionShell === true) {
    unsupported.push('host session shell');
  }
  if (opts.channelSelection !== undefined) {
    unsupported.push('channel workers');
  }
  if (
    opts.standbyOnly === true ||
    opts.standbyPoolSize !== undefined ||
    opts.standbyReplenish !== undefined
  ) {
    unsupported.push('standby-only mode');
  }
  if (extra.sshWorkspace) {
    unsupported.push('SSH workspaces');
  }
  if (extra.localControl) {
    unsupported.push('local control');
  }
  if (extra.agentHostJoin) {
    unsupported.push('agent host join');
  }
  if (unsupported.length > 0) {
    throw new InvalidExecutionSandboxConfigError(
      `tools.executionSandbox does not support qwen serve with ${unsupported.join(', ')}.`,
    );
  }
}

function sameExecutionSandboxPolicy(
  a: ExecutionSandboxSettings,
  b: ExecutionSandboxSettings,
): boolean {
  return (
    (a.backend ?? 'auto') === (b.backend ?? 'auto') &&
    a.filesystem === b.filesystem &&
    a.network === b.network
  );
}

export function assertServeExecutionSandboxPolicyMatches(
  pinned: ExecutionSandboxSettings | undefined,
  candidate: ExecutionSandboxSettings | undefined,
  context: string,
): void {
  if (!pinned && !candidate) return;
  if (!pinned && candidate) {
    throw new InvalidExecutionSandboxConfigError(
      `tools.executionSandbox was introduced after daemon startup (${context}). Restart qwen serve to apply it.`,
    );
  }
  if (pinned && !candidate) {
    throw new InvalidExecutionSandboxConfigError(
      `tools.executionSandbox cannot be disabled while qwen serve is running (${context}).`,
    );
  }
  if (pinned && candidate && !sameExecutionSandboxPolicy(pinned, candidate)) {
    throw new InvalidExecutionSandboxConfigError(
      `tools.executionSandbox changed after daemon startup (${context}). Restart qwen serve to apply the updated policy.`,
    );
  }
}

export function resolveInitialServeExecutionSandbox(
  opts: ServeExecutionSandboxStartupOpts,
  bootOperatorSandboxSettings: Parameters<
    typeof validateExecutionSandboxSelection
  >[0],
  depsBootSettings:
    | Parameters<typeof validateExecutionSandboxSelection>[0]
    | undefined,
  managedLocalWeb: boolean,
): ExecutionSandboxSettings | undefined {
  const operatorPolicy = validateExecutionSandboxSelection(
    bootOperatorSandboxSettings,
  );
  const depsPolicy = depsBootSettings
    ? validateExecutionSandboxSelection(depsBootSettings)
    : undefined;
  if (depsBootSettings && operatorPolicy) {
    assertServeExecutionSandboxPolicyMatches(
      operatorPolicy,
      depsPolicy,
      'boot settings',
    );
  }
  const initialPolicy = operatorPolicy ?? depsPolicy;
  if (initialPolicy) {
    assertServeExecutionSandboxStartupAllowed(opts, { managedLocalWeb });
  }
  return initialPolicy;
}

export async function finalizeServeExecutionSandboxBoot(
  opts: ServeOptions,
  input: {
    initialExecutionSandbox: ExecutionSandboxSettings | undefined;
    bootSettings:
      | Parameters<typeof validateExecutionSandboxSelection>[0]
      | undefined;
    workspaces: readonly string[];
    hasSshWorkspace: boolean;
    managedLocalWeb: boolean;
    shouldProbe: boolean;
    probe?: ServeExecutionSandboxProbe;
  },
): Promise<ExecutionSandboxSettings | undefined> {
  const bootPolicy = input.bootSettings
    ? validateExecutionSandboxSelection(input.bootSettings)
    : undefined;
  if (input.bootSettings && input.initialExecutionSandbox) {
    assertServeExecutionSandboxPolicyMatches(
      input.initialExecutionSandbox,
      bootPolicy,
      'boot settings',
    );
  }
  const pinned = input.initialExecutionSandbox ?? bootPolicy;
  if (!pinned) return undefined;
  const { isLspOptedIn } = await import('../support/config/lsp-opt-in.js');
  const lspEnabled = isLspOptedIn(
    opts.experimentalLsp,
    input.bootSettings as Parameters<typeof isLspOptedIn>[1],
    process.env,
  );
  assertServeExecutionSandboxStartupAllowed(opts, {
    managedLocalWeb: input.managedLocalWeb,
    lspEnabled,
    sshWorkspace: input.hasSshWorkspace,
  });
  opts.mcpPoolActive = false;
  opts.enableSessionShell = false;
  opts.channelSelection = undefined;
  if (input.shouldProbe) {
    await (input.probe ?? probeServeExecutionSandboxWorkspaces)(
      pinned,
      input.workspaces,
    );
  }
  return pinned;
}

export async function assertServeRuntimeExecutionSandbox(
  pinned: ExecutionSandboxSettings | undefined,
  opts: ServeExecutionSandboxStartupOpts,
  mergedSettings:
    | Parameters<typeof validateExecutionSandboxSelection>[0]
    | undefined,
  context: string,
  options?: {
    allowDynamicWorkspace?: boolean;
    checkOperatorSettings?: boolean;
    operatorSettings?: Parameters<typeof validateExecutionSandboxSelection>[0];
  },
): Promise<void> {
  if (options?.allowDynamicWorkspace === false && pinned) {
    throw new InvalidExecutionSandboxConfigError(
      'Dynamic workspace registration is unavailable with tools.executionSandbox.',
    );
  }
  if (options?.checkOperatorSettings || options?.operatorSettings) {
    assertServeExecutionSandboxPolicyMatches(
      pinned,
      validateExecutionSandboxSelection(
        options.operatorSettings ?? readOperatorSandboxSettings(),
      ),
      context,
    );
  }
  assertServeExecutionSandboxPolicyMatches(
    pinned,
    mergedSettings
      ? validateExecutionSandboxSelection(mergedSettings)
      : undefined,
    context,
  );
  if (pinned && mergedSettings) {
    const { isLspOptedIn } = await import('../support/config/lsp-opt-in.js');
    if (
      isLspOptedIn(
        opts.experimentalLsp,
        mergedSettings as Parameters<typeof isLspOptedIn>[1],
        process.env,
      )
    ) {
      assertServeExecutionSandboxStartupAllowed(opts, { lspEnabled: true });
    }
  }
}

/**
 * A freshly spawned `qwen --acp` child loads operator settings itself, so a
 * policy changed after boot would give the daemon an unsandboxed child while
 * it keeps advertising the pinned one. Re-read the operator policy per spawn
 * and fail closed instead; applying a new policy still needs a daemon restart.
 * The child reads its settings after this check returns, so the spawn also
 * hands it the pinned digest and the child refuses `initialize` unless its own
 * policy still matches — no session, therefore no tool execution, on a drift
 * that lands inside the child's startup window.
 */
export function guardServeSandboxChannelSpawns(
  factory: ChannelFactory,
  pinned: ExecutionSandboxSettings | undefined,
): ChannelFactory {
  if (!pinned) return factory;
  const binding = executionSandboxPolicyBinding(pinned);
  const guarded: ChannelFactory = async (
    workspaceCwd,
    childEnvOverrides,
    signal,
    startup,
  ) => {
    assertServeExecutionSandboxPolicyMatches(
      pinned,
      validateExecutionSandboxSelection(readOperatorSandboxSettings()),
      'acp child spawn',
    );
    return factory(
      workspaceCwd,
      {
        ...childEnvOverrides,
        [SERVE_EXECUTION_SANDBOX_BINDING_ENV]: binding,
      },
      signal,
      startup,
    );
  };
  return guarded;
}

export function createServeExecutionSandboxController(
  optsIn: ServeExecutionSandboxStartupOpts,
  bootOperatorSandboxSettings: Parameters<
    typeof validateExecutionSandboxSelection
  >[0],
  deps: {
    bootSettings?: Parameters<typeof validateExecutionSandboxSelection>[0];
    managedLocalWeb?: unknown;
    bridge?: unknown;
    probeExecutionSandbox?: ServeExecutionSandboxProbe;
  },
) {
  const managedLocalWeb = deps.managedLocalWeb !== undefined;
  const initial = resolveInitialServeExecutionSandbox(
    optsIn,
    bootOperatorSandboxSettings,
    deps.bootSettings,
    managedLocalWeb,
  );
  let activeOpts: ServeExecutionSandboxStartupOpts = optsIn;
  let pinned = initial;
  return {
    async finalizeBoot(
      opts: ServeOptions,
      bootSettings:
        | Parameters<typeof validateExecutionSandboxSelection>[0]
        | undefined,
      workspaceInputs: ReadonlyArray<{ cwd: string }>,
    ): Promise<ExecutionSandboxSettings | undefined> {
      activeOpts = opts;
      pinned = await finalizeServeExecutionSandboxBoot(opts, {
        initialExecutionSandbox: initial,
        bootSettings,
        workspaces: workspaceInputs.map((input) => input.cwd),
        hasSshWorkspace: workspaceInputs.some(
          (input) => readSshWorkspace(input.cwd) !== undefined,
        ),
        managedLocalWeb,
        shouldProbe: !deps.bridge || deps.probeExecutionSandbox !== undefined,
        probe: deps.probeExecutionSandbox,
      });
      return pinned;
    },
    assertDynamicAllowed(): void {
      if (pinned) {
        throw new InvalidExecutionSandboxConfigError(
          'Dynamic workspace registration is unavailable with tools.executionSandbox.',
        );
      }
      assertServeExecutionSandboxPolicyMatches(
        undefined,
        validateExecutionSandboxSelection(readOperatorSandboxSettings()),
        'dynamic workspace runtime',
      );
    },
    async assertRuntime(
      mergedSettings:
        | Parameters<typeof validateExecutionSandboxSelection>[0]
        | undefined,
      context: string,
      checkOperatorSettings = false,
      operatorSettings?: Parameters<
        typeof validateExecutionSandboxSelection
      >[0],
    ): Promise<void> {
      await assertServeRuntimeExecutionSandbox(
        pinned,
        activeOpts,
        mergedSettings,
        context,
        checkOperatorSettings
          ? { checkOperatorSettings: true, operatorSettings }
          : undefined,
      );
    },
  };
}

export function getServeSandboxSessionRequestError(
  body: Record<string, unknown>,
): string | undefined {
  if (Array.isArray(body['mcpServers']) && body['mcpServers'].length > 0) {
    return 'tools.executionSandbox does not support MCP servers in qwen serve sessions.';
  }
  if (body['branch'] !== undefined && body['branch'] !== null) {
    return 'Git branch creation is unavailable with tools.executionSandbox.';
  }
  if (body['worktree'] !== undefined && body['worktree'] !== null) {
    return 'Worktree sessions are unavailable with tools.executionSandbox.';
  }
  if (body['executionEngine'] === 'managed') {
    return 'Managed execution engine is unavailable with tools.executionSandbox.';
  }
  const meta =
    typeof body['_meta'] === 'object' &&
    body['_meta'] !== null &&
    !Array.isArray(body['_meta'])
      ? (body['_meta'] as Record<string, unknown>)
      : undefined;
  if (
    body['workingDir'] !== undefined ||
    body['initialCwd'] !== undefined ||
    body['initialWorkingDir'] !== undefined ||
    meta?.[SESSION_INITIAL_CWD_META_KEY] !== undefined ||
    meta?.['qwen.initialWorkingDir'] !== undefined ||
    meta?.['initialWorkingDir'] !== undefined
  ) {
    return 'Custom initial working directories are unavailable with tools.executionSandbox.';
  }
  return undefined;
}

export type ServeExecutionSandboxProbe = (
  policy: ExecutionSandboxSettings,
  workspaces: readonly string[],
) => Promise<void>;

export async function probeServeExecutionSandboxWorkspaces(
  policy: ExecutionSandboxSettings,
  workspaces: readonly string[],
): Promise<void> {
  const [
    { createExecutionSandboxPolicy },
    { admitShellSandbox, probeShellSandbox },
    { Storage },
  ] = await Promise.all([
    import('../support/config/execution-sandbox-config.js'),
    import('@qwen-code/qwen-code-core/sandbox/runtime-shell-policy.js'),
    import('@qwen-code/qwen-code-core/config/storage.js'),
  ]);
  const runtimeRoot = Storage.getRuntimeBaseDir();
  const globalConfigRoot = Storage.getGlobalQwenDir();
  for (const workspace of workspaces) {
    try {
      const requested = createExecutionSandboxPolicy(policy, workspace);
      const admitted = admitShellSandbox(
        {
          sessionId: 'serve-sandbox-probe',
          targetDir: workspace,
          cwd: workspace,
          debugMode: false,
          shellExecutionSandbox: requested,
        },
        runtimeRoot,
        globalConfigRoot,
      );
      if (!admitted) {
        throw new Error('Tool execution sandbox policy was not admitted.');
      }
      await probeShellSandbox(admitted);
    } catch (error) {
      if (error instanceof InvalidExecutionSandboxConfigError) throw error;
      throw new InvalidExecutionSandboxConfigError(
        error instanceof Error ? error.message : String(error),
      );
    }
  }
}
