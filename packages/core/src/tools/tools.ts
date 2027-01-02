/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ToolOutputSize } from './tool-output-size.js';
import type { ApprovalMode } from '../config/approval-mode.js';
import type { SubscriptionQuotaDisplay } from '../utils/subscription-quota.js';
import type {
  CodeModeData,
  ProjectShellReceipt,
} from '../code-mode/tool-call-runtime.js';
import type { ShellResultDisplay } from '../utils/shell-result.js';
import type { FunctionDeclaration, Part, PartListUnion } from '@google/genai';
import { ToolErrorType } from './tool-error.js';
import type { ShellExecutionConfig } from '../services/shellExecutionService.js';
import { SchemaValidator } from '../utils/schemaValidator.js';
import { type AgentStatsSummary } from '../agents/runtime/agent-statistics.js';
import type { AnsiOutput } from '../utils/terminalSerializer.js';
import type { PermissionDecision } from '../permissions/types.js';
import type { VisionBridgeNoticeDisplay } from '../services/visionBridge/vision-bridge-service.js';

/**
 * Represents a validated and ready-to-execute tool call.
 * An instance of this is created by a `ToolBuilder`.
 */
export interface ToolInvocation<
  TParams extends object,
  TResult extends ToolResult,
> {
  /**
   * The validated parameters for this specific invocation.
   */
  params: TParams;

  /** Historical names accepted only when evaluating persisted permissions. */
  readonly permissionAliases?: readonly string[];

  /**
   * Producer-carried MCP identity (server name + tool name on that server),
   * set by MCP tool invocations. Permission matchers read the server
   * boundary from here instead of re-deriving it from a flattened
   * `mcp__<server>__<tool>` spelling, which cannot tell `foo` from `foo_`.
   */
  readonly mcpIdentity?: { serverName: string; serverToolName: string };

  /**
   * Gets a pre-execution description of the tool operation.
   *
   * @returns A markdown string describing what the tool will do.
   */
  getDescription(): string;

  /**
   * Determines what file system paths the tool will affect.
   * @returns A list of such paths.
   */
  toolLocations(): ToolLocation[];

  /**
   * Returns the tool's intrinsic permission for this invocation, based solely
   * on its own parameters (without consulting PermissionManager).
   *
   * - `'allow'` — inherently safe (e.g., read-only commands, `cat`, `ls`).
   * - `'ask'`   — may have side effects, needs user or PM confirmation.
   * - `'deny'`  — security violation (e.g., command substitution in shell).
   *
   * The coreToolScheduler uses this as the *default* permission which may be
   * overridden by PermissionManager rules at L4.
   */
  getDefaultPermission(signal?: AbortSignal): Promise<PermissionDecision>;

  /** Whether the resolved skill, agent or MCP call can use Auto while planning. */
  isReadOnlyForPlan?(): boolean | Promise<boolean>;

  /**
   * Whether this invocation must be approved through an explicit host/user
   * interaction. Permission rules and automatic approval modes cannot satisfy
   * this requirement.
   */
  requiresUserInteraction?(): boolean;

  /**
   * Parameters that permission rules match against, when they differ from
   * `params`. Called after {@link getDefaultPermission} resolves, so an
   * invocation can derive values from work done there, such as the digest of
   * the file a name resolves to. A derived key must overwrite any value the
   * model supplied under it: a rule scoped by that key must never match a
   * value the model chose.
   */
  getPermissionMatchParams?(): Record<string, unknown>;

  /**
   * Whether a host-level allow decision may be confirmed without forwarding
   * an interaction payload. Tools that collect data through their approval
   * surface should return false so the host-provided payload is preserved.
   */
  canAutoApproveOnAllow?(): boolean;

  /**
   * Whether an allow decision must still be reviewed by AUTO mode.
   * This is independent of host interaction-payload forwarding.
   */
  requiresAutoReviewOnAllow?(): boolean;

  /**
   * Constructs confirmation details and optional automatic-approval hooks.
   * A host may call this after a real automatic decision even when no human
   * interaction is required.
   *
   * @param abortSignal Signal to cancel the operation.
   * @returns The confirmation details for the UI to display.
   */
  getConfirmationDetails(
    abortSignal: AbortSignal,
  ): Promise<ToolCallConfirmationDetails>;

  /**
   * Executes the tool with the validated parameters.
   * @param signal AbortSignal for tool cancellation.
   * @param updateOutput Optional callback to stream output.
   * @returns Result of the tool execution.
   */
  execute(
    signal: AbortSignal,
    updateOutput?: (output: ToolResultDisplay) => void,
    shellExecutionConfig?: ShellExecutionConfig,
  ): Promise<TResult>;

  /** Measured duration of work that is not recorded elsewhere. */
  getAttributedDurationMs?(): number | undefined;

  /**
   * Release prepared resources when the call settles or drops this
   * invocation for one built from new input; may be called more than once.
   */
  release?(): Promise<void>;

  /** Original model input for a wrapped shell result, never execution input. */
  setOriginalShellCommand?(command: string | null): void;
}

/**
 * A convenience base class for ToolInvocation.
 */
export abstract class BaseToolInvocation<
  TParams extends object,
  TResult extends ToolResult,
> implements ToolInvocation<TParams, TResult>
{
  constructor(readonly params: TParams) {}

  abstract getDescription(): string;

  toolLocations(): ToolLocation[] {
    return [];
  }

  /**
   * Default: read-only tools return 'allow'. Override in subclasses for
   * tools with side effects.
   */
  getDefaultPermission(): Promise<PermissionDecision> {
    return Promise.resolve('allow');
  }

  requiresUserInteraction(): boolean {
    return false;
  }

  canAutoApproveOnAllow(): boolean {
    return true;
  }

  requiresAutoReviewOnAllow(): boolean {
    return false;
  }

  /**
   * Default fallback: returns a generic 'info' confirmation dialog using the
   * tool's getDescription(). This ensures that even tools whose
   * getDefaultPermission() returns 'allow' can still be prompted when PM
   * rules override the decision to 'ask' at L4.
   *
   * Tools with richer confirmation UIs (Shell, Edit, MCP, etc.) override this.
   */
  getConfirmationDetails(
    _abortSignal: AbortSignal,
  ): Promise<ToolCallConfirmationDetails> {
    const details: ToolInfoConfirmationDetails = {
      type: 'info',
      title: `Confirm ${this.constructor.name.replace(/Invocation$/, '')}`,
      prompt: this.getDescription(),
      onConfirm: async (
        _outcome: ToolConfirmationOutcome,
        _payload?: ToolConfirmationPayload,
      ) => {
        // No-op: persistence is handled by coreToolScheduler via PM rules
      },
    };
    return Promise.resolve(details);
  }

  abstract execute(
    signal: AbortSignal,
    updateOutput?: (output: ToolResultDisplay) => void,
    shellExecutionConfig?: ShellExecutionConfig,
  ): Promise<TResult>;
}

/**
 * A type alias for a tool invocation where the specific parameter and result types are not known.
 */
export type AnyToolInvocation = ToolInvocation<object, ToolResult>;

/** One declared output of a media-policy tool (see
 * {@link MediaPolicyToolDescriptor}). */
export interface MediaPolicyToolOutputSpec {
  /** What the output is: a derived media artifact, a disclosure text, or
   * a non-media file artifact (e.g. a `role: 'transcript'` UTF-8
   * text/plain file — policy design §6.2). */
  kind: 'media' | 'text' | 'file';
  /** Role label for text/file outputs (e.g. 'disclosure', 'transcript'). */
  role?: string;
  /** MIME types the output may carry (media and file outputs). */
  mimeTypes?: string[];
  /** Whether a successful run MUST produce this output. */
  required: boolean;
  /** Whether the output is a lossy transformation of its input. A lossy
   * media output obligates a disclosure text alongside it. */
  lossy?: boolean;
}

/**
 * Code-registration fact marking a tool as an omni media-policy tool —
 * declared by the tool class itself, immutable at runtime, and never
 * configurable. Its presence is what the scheduler's modelAccess gate,
 * the declaration surfaces, and the fixed-policy orchestrator key off:
 * config can never turn an ordinary tool into a policy tool (or the
 * reverse).
 */
export interface MediaPolicyToolDescriptor {
  kind: 'media_policy';
  /** Media modalities the tool accepts as input. */
  inputMediaTypes: Array<'image' | 'audio' | 'video'>;
  /** Outputs a successful run may/must produce. */
  outputs: MediaPolicyToolOutputSpec[];
  /** JSON schema for `omni.processing.policyTools.<name>.settings`. */
  settingsSchema?: object;
  /**
   * Parameter names only the OPERATOR may set — via
   * `policyTools.<name>.settings` or `modelAccess.defaultArguments` /
   * `lockedArguments` — never the caller of a gated model/client call.
   * For endpoint/credential selectors (e.g. a request base URL plus the
   * NAME of the env var read for its bearer token): a model-controlled
   * pair would let injected content exfiltrate arbitrary environment
   * secrets to an attacker host. The modelAccess gate rejects gated calls
   * that name these keys, and the declaration projection hides them from
   * the model. Fixed-policy arguments (operator-authored settings.json)
   * are unaffected.
   */
  operatorOnlyParams?: readonly string[];
  /**
   * Transform-semantics version, part of the degradation-cache
   * fingerprint (decision D2). Bump it whenever the tool starts producing
   * different bytes for the same input and arguments (encoder change,
   * default pipeline change), so stale cached derivatives are not reused.
   */
  version?: string;
}

/**
 * Interface for a tool builder that validates parameters and creates invocations.
 */
export interface ToolBuilder<
  TParams extends object,
  TResult extends ToolResult,
> {
  /**
   * The internal name of the tool (used for API calls).
   */
  name: string;

  /**
   * The user-friendly display name of the tool.
   */
  displayName: string;

  /**
   * Description of what the tool does.
   */
  description: string;

  /**
   * The kind of tool for categorization and permissions
   */
  kind: Kind;

  /**
   * Function declaration schema from @google/genai.
   */
  schema: FunctionDeclaration;

  /**
   * Whether the tool's output should be rendered as markdown.
   */
  isOutputMarkdown: boolean;

  /**
   * Whether the tool supports live (streaming) output.
   */
  canUpdateOutput: boolean;

  /**
   * Validates raw parameters and builds a ready-to-execute invocation.
   * @param params The raw, untrusted parameters from the model.
   * @returns A valid `ToolInvocation` if successful. Throws an error if validation fails.
   */
  build(params: TParams): ToolInvocation<TParams, TResult>;
}

/**
 * New base class for tools that separates validation from execution.
 * New tools should extend this class.
 */
export abstract class DeclarativeTool<
  TParams extends object,
  TResult extends ToolResult,
> implements ToolBuilder<TParams, TResult>
{
  declare readonly codeModeResultSignature?: string;
  declare readonly codeModeResultKind?:
    | 'paths'
    | 'entries'
    | 'matches'
    | 'shell';
  // Show the first line of the description before the model searches for this tool.
  declare readonly alwaysListsWhenToUse?: boolean;

  constructor(
    readonly name: string,
    readonly displayName: string,
    readonly description: string,
    readonly kind: Kind,
    readonly parameterSchema: unknown,
    readonly isOutputMarkdown: boolean = true,
    readonly canUpdateOutput: boolean = false,
    /**
     * When true, this tool is hidden from the initial function-declaration list
     * sent to the model to save tokens. The model discovers it on-demand via the
     * {@link ToolNames.TOOL_SEARCH} tool and invokes it through
     * {@link ToolNames.TOOL_CALL}, keeping the declaration list stable. Mirrors
     * the `shouldDefer` field described in Claude Code's tool framework.
     */
    readonly shouldDefer: boolean = false,
    /**
     * When true, this tool is always included in the function-declaration list
     * even in contexts where deferral is the default. Used for meta tools like
     * ToolSearch itself.
     */
    readonly alwaysLoad: boolean = false,
    /**
     * Optional space-separated keywords used by ToolSearch's keyword-match
     * scoring. Complements the tool's name and description.
     */
    readonly searchHint?: string,
  ) {}

  get schema(): FunctionDeclaration {
    return {
      name: this.name,
      description: this.description,
      parametersJsonSchema: this.parameterSchema,
    };
  }

  /**
   * Present iff this tool is an omni media-policy tool. A code-level fact
   * of the tool class (not configuration): the scheduler's modelAccess
   * gate, the declaration surfaces, and the fixed-policy orchestrator all
   * key off it. Default: not a media-policy tool.
   */
  get mediaPolicyDescriptor(): MediaPolicyToolDescriptor | undefined {
    return undefined;
  }

  /**
   * Max model-facing characters for this tool's output before the scheduler
   * spills it to disk (mirrors Claude Code's per-tool `maxResultSizeChars`).
   *   - `undefined` → use the global truncation threshold.
   *   - `Infinity`  → self-managed (the tool does its own size control, e.g.
   *     ReadFile's line-based paging), exempt from scheduler char truncation.
   * Override in subclasses to opt into a per-tool budget.
   */
  get maxOutputChars(): number | undefined {
    return undefined;
  }

  /**
   * Direction kept when this tool's oversized output is truncated: `'head'`
   * (beginning, e.g. shell), `'tail'` (end, e.g. background agents), or
   * `'both'` (first + last, the default).
   */
  get truncateKeep(): 'head' | 'tail' | 'both' {
    return 'both';
  }

  /**
   * Projects tool params for the AUTO approval mode classifier.
   *
   * Tools with security-relevant parameters (file paths, shell commands,
   * URLs) should override this to redact voluminous or sensitive fields
   * (full content, secrets) while exposing enough for the classifier to
   * judge safety.
   *
   * Returns:
   *   - object: projected params to send to the classifier
   *   - empty string: signals "no security relevance" — the classifier
   *     transcript will record only the tool name
   *   - undefined: fall back to raw params (only safe when the tool is
   *     known to have no sensitive params)
   *
   * Default is the empty-string sentinel — fail-closed: a tool that has
   * not opted in does not leak its raw parameters (potentially containing
   * API keys, tokens, file contents) into the classifier LLM prompt.
   * Tools that want their args inspected by the classifier for safety
   * judgement should override this and return an object with only the
   * security-relevant fields. Note that `DiscoveredMCPTool` overrides
   * this and forwards a bounded projection of every MCP call's arguments
   * by default (see `mcp-classifier-input.ts`; opt out with
   * `permissions.autoMode.mcp.forwardArguments: false`).
   */
  toAutoClassifierInput(
    _params: TParams,
  ): Record<string, unknown> | string | undefined {
    return '';
  }

  /**
   * Validates the raw tool parameters.
   * Subclasses should override this to add custom validation logic
   * beyond the JSON schema check.
   * @param params The raw parameters from the model.
   * @returns An error message string if invalid, null otherwise.
   */
  validateToolParams(_params: TParams): string | null {
    // Base implementation can be extended by subclasses.
    return null;
  }

  /**
   * The core of the new pattern. It validates parameters and, if successful,
   * returns a `ToolInvocation` object that encapsulates the logic for the
   * specific, validated call.
   * @param params The raw, untrusted parameters from the model.
   * @returns A `ToolInvocation` instance.
   */
  abstract build(params: TParams): ToolInvocation<TParams, TResult>;

  /**
   * A convenience method that builds and executes the tool in one step.
   * Throws an error if validation fails.
   * @param params The raw, untrusted parameters from the model.
   * @param signal AbortSignal for tool cancellation.
   * @param updateOutput Optional callback to stream output.
   * @returns The result of the tool execution.
   */
  async buildAndExecute(
    params: TParams,
    signal: AbortSignal,
    updateOutput?: (output: ToolResultDisplay) => void,
    shellExecutionConfig?: ShellExecutionConfig,
  ): Promise<TResult> {
    const invocation = this.build(params);
    return invocation.execute(signal, updateOutput, shellExecutionConfig);
  }

  /**
   * Similar to `build` but never throws.
   * @param params The raw, untrusted parameters from the model.
   * @returns A `ToolInvocation` instance.
   */
  private silentBuild(
    params: TParams,
  ): ToolInvocation<TParams, TResult> | Error {
    try {
      return this.build(params);
    } catch (e) {
      if (e instanceof Error) {
        return e;
      }
      return new Error(String(e));
    }
  }

  /**
   * A convenience method that builds and executes the tool in one step.
   * Never throws.
   * @param params The raw, untrusted parameters from the model.
   * @params abortSignal a signal to abort.
   * @returns The result of the tool execution.
   */
  async validateBuildAndExecute(
    params: TParams,
    abortSignal: AbortSignal,
  ): Promise<ToolResult> {
    const invocationOrError = this.silentBuild(params);
    if (invocationOrError instanceof Error) {
      const errorMessage = invocationOrError.message;
      return {
        llmContent: `Error: Invalid parameters provided. Reason: ${errorMessage}`,
        returnDisplay: errorMessage,
        error: {
          message: errorMessage,
          type: ToolErrorType.INVALID_TOOL_PARAMS,
        },
      };
    }

    try {
      return await invocationOrError.execute(abortSignal);
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      return {
        llmContent: `Error: Tool call execution failed. Reason: ${errorMessage}`,
        returnDisplay: errorMessage,
        error: {
          message: errorMessage,
          type: ToolErrorType.EXECUTION_FAILED,
        },
      };
    }
  }
}

/**
 * New base class for declarative tools that separates validation from execution.
 * New tools should extend this class, which provides a `build` method that
 * validates parameters before deferring to a `createInvocation` method for
 * the final `ToolInvocation` object instantiation.
 */
export abstract class BaseDeclarativeTool<
  TParams extends object,
  TResult extends ToolResult,
> extends DeclarativeTool<TParams, TResult> {
  build(params: TParams): ToolInvocation<TParams, TResult> {
    const validationError = this.validateToolParams(params);
    if (validationError) {
      throw new Error(validationError);
    }
    return this.createInvocation(params);
  }

  override validateToolParams(params: TParams): string | null {
    const errors = SchemaValidator.validate(
      this.schema.parametersJsonSchema,
      params,
    );

    if (errors) {
      return errors;
    }
    return this.validateToolParamValues(params);
  }

  protected validateToolParamValues(_params: TParams): string | null {
    // Base implementation can be extended by subclasses.
    return null;
  }

  protected abstract createInvocation(
    params: TParams,
  ): ToolInvocation<TParams, TResult>;
}

/**
 * A type alias for a declarative tool where the specific parameter and result types are not known.
 */
export type AnyDeclarativeTool = DeclarativeTool<object, ToolResult>;

export { isTool } from '../utils/is-tool.js';

export type ToolArtifactKind =
  | 'file'
  | 'link'
  | 'html'
  | 'image'
  | 'video'
  | 'audio'
  | 'pdf'
  | 'notebook'
  | 'document'
  | 'other';

export type ToolResultArtifactState = 'undecided' | 'none' | 'reusable';

export interface ToolResultBoundaryArtifact {
  state: ToolResultArtifactState;
  kinds: Array<ToolArtifactKind | 'unknown'>;
}

export type ToolArtifactStorage =
  | 'workspace'
  | 'external_url'
  | 'managed'
  | 'published';

export interface ToolArtifact {
  kind?: ToolArtifactKind;
  storage?: ToolArtifactStorage;
  title: string;
  description?: string;
  workspacePath?: string;
  managedId?: string;
  url?: string;
  mimeType?: string;
  sizeBytes?: number;
  metadata?: Record<string, string | number | boolean | null>;
  /** Only refresh an artifact the session already has; never create one. */
  updateOnly?: boolean;
}

export interface ToolResult {
  codeModeData?: CodeModeData;
  /** In-process projection used only after a nested shell call settles. */
  projectCodeModeShell?: ProjectShellReceipt;
  /** Verified read-only shell fingerprint propagated by code mode exec. */
  shellReadKey?: string;
  /** Merged active execution duration (ms) of nested read-only shell calls in code mode exec. */
  shellReadDurationMs?: number;
  /** Numeric size before a producer reduces its semantic result. */
  rawOutputSize?: ToolOutputSize | null;
  /**
   * Set when the producer bounded its own render: the returned body is
   * shortened. `rawOutputSize` may still be `null` (the pre-reduction size is
   * unrecoverable), but the truncation fact itself is known here.
   */
  truncatedByProducer?: boolean;
  /**
   * Content meant to be included in LLM history.
   * This should represent the factual outcome of the tool execution.
   */
  llmContent: PartListUnion;

  /**
   * Internal runtime metadata recording the producer persistence decision
   * before final aggregation.
   * `undefined` means no decision was made; `[]` means a decision was made but
   * no reusable artifact exists; a non-empty array lists reusable producer
   * artifact paths. Downstream finalization treats any defined value as a
   * completed decision for this producer output and does not persist it again.
   * Other artifact channels remain independent and may still be aggregated
   * later.
   */
  persistedOutputFiles?: string[];

  /** Reusable producer artifact to reference only if finalization cannot write. */
  fallbackPersistedOutputFiles?: string[];

  /** Producer-owned reason and recovery handle, preserved as one unit. */
  recoveryText?: string;

  /**
   * Internal runtime marker: the producer already sized `llmContent` against
   * its own declared character budget, whether or not anything was cut. Records
   * the size decision, where `persistedOutputFiles` records the persistence
   * one. Set it only on paths that ran that check, never by tool identity: the
   * scheduler's generic single-result gate stands down for a marked body. On
   * the success path the per-tool budget still applies, and a timed-out call's
   * detail is re-bounded at the producer's declared budget; the ordinary
   * failure path has no per-tool pass, so a producer that marks a body there
   * is bounding it alone. The aggregate batch budget applies on every path.
   */
  outputBudgetApplied?: boolean;

  /**
   * Set by a producer that knows its own work was cut short but reports that
   * outcome as an ordinary result instead of throwing. The scheduler uses it to
   * tell the model the call was interrupted rather than completed.
   */
  interruptedBeforeCompletion?: boolean;

  /**
   * Set when the result names work that keeps running after the call, such
   * as a shell moved to the background for a user message. A call cancelled
   * after this result keeps it, so the model still learns the task.
   */
  keptWhenCancelled?: boolean;

  /**
   * Markdown string for user display.
   * This provides a user-friendly summary or visualization of the result.
   * NOTE: This might also be considered UI-specific and could potentially be
   * removed or modified in a further refactor if the server becomes purely API-driven.
   * For now, we keep it as the core logic in ReadFileTool currently produces it.
   */
  returnDisplay: ToolResultDisplay;

  /**
   * Concrete filesystem paths discovered or touched during successful execution.
   * Scheduler-side path activation consumes these in addition to input fields.
   */
  resultFilePaths?: string[];

  /**
   * The full collected set a result's count is computed over, before any
   * display slice: glob's header certifies the collected count, so a
   * containment check that reads only `resultFilePaths` would certify hits
   * it never inspected.
   */
  collectedFilePaths?: string[];

  /**
   * Structured artifacts produced by this tool call. Daemon/session surfaces
   * consume this as metadata only; the producer remains responsible for the
   * underlying file, URL, or managed resource lifecycle.
   */
  artifacts?: ToolArtifact[];

  /** The tool returned a failure result. Its body is in llmContent. */
  isError?: boolean;

  /**
   * If this property is present, the tool call is considered a failure.
   */
  error?: {
    message: string; // raw error message
    type?: ToolErrorType; // An optional machine-readable error type (e.g., 'FILE_NOT_FOUND').
  };

  /**
   * Optional model override propagated from skill execution.
   * When present, the client should use this model for subsequent
   * turns within the same agentic loop.
   */
  modelOverride?: string;

  /** A Skill load had no tool grants or hooks, or approved the recorded settings. */
  skillRestoreEffects?: false | string;

  /** Display metadata only. Warnings must not contain skill or command text. */
  skillActivation?: {
    kind: 'query' | 'loaded' | 'reused' | 'command';
    source?: 'bundled' | 'project' | 'user' | 'extension';
    warnings?: string[];
  };

  /**
   * End the current turn after recording this successful result, for example
   * at a Goal checkpoint or when another session takes over implementation.
   */
  terminateTurn?: boolean;

  /**
   * A tool hook of a call this tool ran (a Code Mode `exec` call) returned
   * `continue: false`: the turn ends after this batch, with this reason.
   */
  hookStopReason?: string;
}

/**
 * Detects cycles in a JSON schemas due to `$ref`s.
 * @param schema The root of the JSON schema.
 * @returns `true` if a cycle is detected, `false` otherwise.
 */
export function hasCycleInSchema(schema: object): boolean {
  function resolveRef(ref: string): object | null {
    if (!ref.startsWith('#/')) {
      return null;
    }
    const path = ref.substring(2).split('/');
    let current: unknown = schema;
    for (const segment of path) {
      if (
        typeof current !== 'object' ||
        current === null ||
        !Object.prototype.hasOwnProperty.call(current, segment)
      ) {
        return null;
      }
      current = (current as Record<string, unknown>)[segment];
    }
    return current as object;
  }

  function traverse(
    node: unknown,
    visitedRefs: Set<string>,
    pathRefs: Set<string>,
  ): boolean {
    if (typeof node !== 'object' || node === null) {
      return false;
    }

    if (Array.isArray(node)) {
      for (const item of node) {
        if (traverse(item, visitedRefs, pathRefs)) {
          return true;
        }
      }
      return false;
    }

    if ('$ref' in node && typeof node.$ref === 'string') {
      const ref = node.$ref;
      if (ref === '#/' || pathRefs.has(ref)) {
        // A ref to just '#/' is always a cycle.
        return true; // Cycle detected!
      }
      if (visitedRefs.has(ref)) {
        return false; // Bail early, we have checked this ref before.
      }

      const resolvedNode = resolveRef(ref);
      if (resolvedNode) {
        // Add it to both visited and the current path
        visitedRefs.add(ref);
        pathRefs.add(ref);
        const hasCycle = traverse(resolvedNode, visitedRefs, pathRefs);
        pathRefs.delete(ref); // Backtrack, leaving it in visited
        return hasCycle;
      }
    }

    // Crawl all the properties of node
    for (const key in node) {
      if (Object.prototype.hasOwnProperty.call(node, key)) {
        if (
          traverse(
            (node as Record<string, unknown>)[key],
            visitedRefs,
            pathRefs,
          )
        ) {
          return true;
        }
      }
    }

    return false;
  }

  return traverse(schema, new Set<string>(), new Set<string>());
}

export interface AgentResultDisplay {
  type: 'task_execution';
  subagentName: string;
  subagentColor?: string;
  taskDescription: string;
  taskPrompt: string;
  executionMode?: 'foreground' | 'background';
  /** Which executor runs this subagent; `in-process` is an ordinary Qwen agent. */
  executor?: 'acp' | 'codex' | 'in-process';
  /** Whether the registered subagent session is available for inspection. */
  subagentSessionReady?: boolean;
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'background';
  terminateReason?: string;
  result?: string;
  executionSummary?: AgentStatsSummary;
  skills?: string[];
  /** Real-time output-token count during execution, accumulated across subagent rounds. */
  tokenCount?: number;

  // If the subagent is awaiting approval for a tool call,
  // this contains the confirmation details for inline UI rendering.
  pendingConfirmation?: ToolCallConfirmationDetails;
  pendingConfirmationCallId?: string;
  /** UI key that distinguishes requests even when their call IDs match. */
  pendingConfirmationKey?: string;
  /** The nested agent that asks, if it is not this one. */
  pendingConfirmationAgent?: string;

  toolCalls?: Array<{
    callId: string;
    name: string;
    status: 'executing' | 'awaiting_approval' | 'success' | 'failed';
    error?: string;
    args?: Record<string, unknown>;
    result?: string;
    resultDisplay?: string;
    responseParts?: Part[];
    boundaryArtifact?: ToolResultBoundaryArtifact;
    description?: string;
  }>;
}

export interface AnsiOutputDisplay {
  ansiOutput: AnsiOutput;
  totalLines?: number;
  totalBytes?: number;
  timeoutMs?: number;
}

/**
 * Structured progress data following the MCP notifications/progress spec.
 * @see https://modelcontextprotocol.io/specification/2025-06-18/basic/utilities/progress
 */
export interface McpToolProgressData {
  type: 'mcp_tool_progress';
  /** Current progress value (must increase with each notification) */
  progress: number;
  /** Optional total value indicating the operation's target */
  total?: number;
  /** Optional human-readable progress message */
  message?: string;
}

export interface McpAppResourceCsp {
  connectDomains?: string[];
  resourceDomains?: string[];
  frameDomains?: string[];
  baseUriDomains?: string[];
}

export interface McpAppResourcePermissions {
  camera?: Record<string, never>;
  microphone?: Record<string, never>;
  geolocation?: Record<string, never>;
  clipboardWrite?: Record<string, never>;
}

export interface McpAppToolResult {
  content?: Array<{
    type: string;
    text?: string;
    data?: string;
    mimeType?: string;
    [key: string]: unknown;
  }>;
  isError?: boolean;
  structuredContent?: unknown;
  [key: string]: unknown;
}

/** A completed MCP tool call with an interactive MCP Apps resource. */
export interface McpAppResultDisplay {
  type: 'mcp_app';
  requiredFeature?: 'generated-ui';
  serverName: string;
  resourceUri: string;
  html: string;
  toolResult: McpAppToolResult;
  toolArguments: Record<string, unknown>;
  fallbackText: string;
  csp?: McpAppResourceCsp;
  permissions?: McpAppResourcePermissions;
}

/**
 * Structured heartbeat for silent foreground shell commands, emitted through
 * the updateOutput channel while no display update has fired for
 * `tools.shell.heartbeatIntervalMs` (default 10s). Carries liveness stats
 * only — never command output — and never enters model context. Consumers
 * that render live output (TUI, subagent views) ignore it; the ACP session
 * and stream-json adapters forward it so headless gateways can distinguish
 * "still running" from a dead execution chain.
 */
export interface ShellProgressData {
  type: 'shell_progress';
  /** Monotonic elapsed time since the process spawned (post-PTY-init), in ms. */
  elapsedMs: number;
  /** Monotonic age of the last output chunk, in ms; absent = no output yet. */
  lastOutputAgeMs?: number;
  /** Cumulative output stats; only present on the PTY/AnsiOutput path. */
  totalLines?: number;
  totalBytes?: number;
  /** Effective timeout governing this command (including the 120s default); absent when disabled. */
  timeoutMs?: number;
}

export function isShellProgressData(
  display: unknown,
): display is ShellProgressData {
  return (
    typeof display === 'object' &&
    display !== null &&
    'type' in display &&
    (display as ShellProgressData).type === 'shell_progress'
  );
}

export const MAX_TERMINAL_IMAGE_BYTES = 8 * 1024 * 1024;

export interface TerminalImageDisplay {
  type: 'terminal_image';
  filePath: string;
  mimeType: 'image/png';
}

export function isTerminalImageDisplay(
  display: unknown,
): display is TerminalImageDisplay {
  return (
    typeof display === 'object' &&
    display !== null &&
    'type' in display &&
    display.type === 'terminal_image' &&
    'filePath' in display &&
    typeof display.filePath === 'string' &&
    'mimeType' in display &&
    display.mimeType === 'image/png'
  );
}

export interface AskUserQuestionResultDisplay {
  type: 'ask_user_question_answers';
  text: string;
  answers: Array<{ question: string; answer: string }>;
}

export type ToolResultDisplay =
  | SubscriptionQuotaDisplay
  | ShellResultDisplay
  | string
  | AdvisorReviewDisplay
  | AdvisorAdviceDisplay
  | AskUserQuestionResultDisplay
  | FileDiff
  | TodoResultDisplay
  | PlanResultDisplay
  | AgentResultDisplay
  | TeamResultDisplay
  | TaskListResultDisplay
  | FindingsResultDisplay
  | AnsiOutputDisplay
  | McpToolProgressData
  | McpAppResultDisplay
  | VisionBridgeNoticeDisplay
  | ShellProgressData
  | TerminalImageDisplay;

export interface AdvisorAdviceDisplay {
  type: 'advisor_advice';
  model?: string;
  text: string;
}

export type AdvisorDisplay = AdvisorReviewDisplay | AdvisorAdviceDisplay;

export function isAdvisorDisplay(display: unknown): display is AdvisorDisplay {
  return (
    isAdvisorReviewDisplay(display) ||
    (typeof display === 'object' &&
      display !== null &&
      'type' in display &&
      display.type === 'advisor_advice' &&
      'text' in display &&
      typeof display.text === 'string')
  );
}

export function formatAdvisorDisplay(display: AdvisorDisplay): string {
  return display.type === 'advisor_advice'
    ? display.text
    : formatAdvisorReview(display);
}

export interface AdvisorReviewDisplay {
  type: 'advisor_review';
  model?: string;
  verdict: string;
  risks: string;
  missingEvidence: string;
  recommendation: string;
}

export function formatAdvisorReview(review: AdvisorReviewDisplay): string {
  return [
    '## Verdict',
    review.verdict.trim(),
    '## Risks',
    review.risks.trim(),
    '## Missing evidence',
    review.missingEvidence.trim(),
    '## Recommendation',
    review.recommendation.trim(),
  ].join('\n\n');
}

export function isAdvisorReviewDisplay(
  display: unknown,
): display is AdvisorReviewDisplay {
  return (
    typeof display === 'object' &&
    display !== null &&
    'type' in display &&
    display.type === 'advisor_review' &&
    'verdict' in display &&
    typeof display.verdict === 'string' &&
    'risks' in display &&
    typeof display.risks === 'string' &&
    'missingEvidence' in display &&
    typeof display.missingEvidence === 'string' &&
    'recommendation' in display &&
    typeof display.recommendation === 'string'
  );
}

export interface TeamResultDisplay {
  type: 'team_result';
  teamName: string;
  action: 'created' | 'deleted';
  memberCount?: number;
  createdAt?: number;
}

export interface TaskListResultDisplay {
  type: 'task_list';
  tasks: Array<{
    id: string;
    subject: string;
    status: string;
    owner?: string;
  }>;
}

export interface FileDiff {
  fileDiff: string;
  fileName: string;
  /**
   * Full (project-relative or absolute) path to the edited file, as passed
   * to the tool. UI consumers must prefer this over `fileName` when
   * resolving a clickable/openable location — `fileName` is a basename and
   * cannot be used to locate files outside the workspace root.
   */
  filePath?: string;
  originalContent: string | null;
  newContent: string;
  diffStat?: DiffStat;
  truncatedForSession?: boolean;
  fileDiffLength?: number;
  originalContentLength?: number;
  newContentLength?: number;
  fileDiffTruncated?: boolean;
  originalContentTruncated?: boolean;
  newContentTruncated?: boolean;
}

export interface DiffStat {
  model_added_lines: number;
  model_removed_lines: number;
  model_added_chars: number;
  model_removed_chars: number;
  user_added_lines: number;
  user_removed_lines: number;
  user_added_chars: number;
  user_removed_chars: number;
}

/**
 * One review finding as the `report_findings` tool hands it to clients.
 *
 * Field names and enum spellings deliberately match the `qwen review
 * findings` artifact (`packages/cli/src/commands/review/findings.ts`) so the model
 * copies values straight out of the artifact instead of translating them —
 * a translation layer between two spellings of the same list is where
 * severities have historically drifted.
 */
export interface ReportedFinding {
  /** The findings artifact's id (`R<round>-<n>` / `D<round>-<n>`), when one exists. */
  id?: string;
  severity: 'Critical' | 'Suggestion' | 'Nice to have';
  /** Verification confidence. Absent on an unverified (low-effort) pass. */
  confidence?: 'high' | 'low';
  /** Where the finding came from. */
  source?: 'review' | 'build' | 'test' | 'probe' | 'lint';
  file: string;
  line?: number;
  /** One sentence stating the defect. */
  summary: string;
  /** `summary` compressed to <= 60 characters, for a compact list UI. */
  shortSummary: string;
  /** The concrete trigger and wrong outcome. */
  failureScenario: string;
  /** Free-form kebab-case tag (`correctness`, `security`, …). */
  category?: string;
  /** Which way a Critical fails — see `FINDING_DIRECTIONS`. */
  direction?: 'certifies-falsely' | 'fails-closed';
  /** What a Critical is measured against — see `FINDING_BASELINES`. */
  baseline?: 'regression' | 'new-surface';
  /** Set only on a re-report after fixes were applied. */
  outcome?: 'fixed' | 'skipped' | 'no_change_needed';
  /** The fixer's reason — mainly for `skipped`. */
  outcomeNote?: string;
}

export interface FindingsResultDisplay {
  type: 'findings_list';
  /** The review effort the findings came from. */
  level?: 'low' | 'medium' | 'high';
  findings: ReportedFinding[];
  /**
   * Set by history/recording compaction when the retained-display budget
   * evicted the least severe tail of a larger list: how many findings were
   * removed. The retained prefix keeps the most severe entries.
   */
  omittedFindings?: number;
}

export interface TodoResultDisplay {
  type: 'todo_list';
  planId?: string;
  todos: Array<{
    id: string;
    content: string;
    status: 'pending' | 'in_progress' | 'completed';
    blockedBy?: string[];
  }>;
  unchanged?: boolean;
}

export interface PlanResultDisplay {
  type: 'plan_summary';
  message: string;
  plan: string;
  rejected?: boolean;
  childSessionId?: string;
  planApprovalId?: string;
}

export interface ToolEditConfirmationDetails {
  type: 'edit';
  title: string;
  onConfirm: (
    outcome: ToolConfirmationOutcome,
    payload?: ToolConfirmationPayload,
  ) => Promise<void>;
  /**
   * When true, the UI should not show "Always allow" options (ProceedAlwaysProject/User).
   * Set when an explicit interaction or PM 'ask' rule cannot be replaced by
   * a persisted allow rule.
   */
  hideAlwaysAllow?: boolean;
  fileName: string;
  filePath: string;
  fileDiff: string;
  originalContent: string | null;
  newContent: string;
  isModifying?: boolean;
  /** Hide UI affordances that let the user edit the proposed content. */
  hideModify?: boolean;
  /** Skip opening or resolving an IDE diff for this confirmation. */
  skipIdeDiff?: boolean;
  /** Informational warnings to render alongside the proposed diff. */
  warnings?: string[];
}

export interface ToolConfirmationPayload {
  /** Result of an operation committed by the trusted confirmation host. */
  hostResult?: unknown;
  /** Execution permission displayed when approving a DAC plan. */
  expectedPlanExecutionMode?: string;
  /** Execution approval mode explicitly chosen by the user on plan approval. */
  requestedPlanExecutionMode?: string;
  /** Single-use daemon approval for implementation in a fresh session. */
  planApprovalId?: string;
  // used to override `modifiedProposedContent` for modifiable tools in the
  // inline modify flow
  newContent?: string;
  // used to provide custom cancellation message when outcome is Cancel
  cancelMessage?: string;
  // Set on a Cancel the user did not choose: the request expired, the system
  // withdrew it, or it failed. Recorded as that approval decision.
  cancelReason?: 'expired' | 'aborted' | 'error';
  // Permission rules to persist when user selects ProceedAlwaysProject/User.
  // Populated by the tool's getConfirmationDetails() and read by
  // coreToolScheduler.handleConfirmationResponse() for persistence.
  permissionRules?: string[];
  // used to pass user answers from ask_user_question tool
  answers?: Record<string, string>;
  // Tool args that the host approved in place of the original ones, from the
  // stream-json `can_use_tool` answer. The scheduler validates them and checks
  // their permission before it runs the call with them.
  updatedInput?: Record<string, unknown>;
}

export interface ToolExecuteConfirmationDetails {
  type: 'exec';
  title: string;
  onConfirm: (
    outcome: ToolConfirmationOutcome,
    payload?: ToolConfirmationPayload,
  ) => Promise<void>;
  /** @see ToolEditConfirmationDetails.hideAlwaysAllow */
  hideAlwaysAllow?: boolean;
  command: string;
  rootCommand: string;
  /** Plain-text approval details for clients that render tool call content. */
  approvalText?: string;
  /** Permission rules extracted by extractCommandRules(), used for display and persistence. */
  permissionRules?: string[];
  /**
   * Optional informational warnings to surface in the confirmation dialog,
   * one short string per warning. Currently used to flag commands that
   * contain shell command substitution (`$(...)`, backticks, `<(...)`,
   * `>(...)`) so the user can review them before approving. Renderers
   * should display these alongside the command, not as errors.
   */
  warnings?: string[];
}

export interface ToolMcpConfirmationDetails {
  type: 'mcp';
  title: string;
  /** @see ToolEditConfirmationDetails.hideAlwaysAllow */
  hideAlwaysAllow?: boolean;
  serverName: string;
  toolName: string;
  toolDisplayName: string;
  onConfirm: (
    outcome: ToolConfirmationOutcome,
    payload?: ToolConfirmationPayload,
  ) => Promise<void>;
  /** Permission rule for this MCP tool, e.g. 'mcp__server__tool'. */
  permissionRules?: string[];
}

export interface ToolInfoConfirmationDetails {
  type: 'info';
  title: string;
  onConfirm: (
    outcome: ToolConfirmationOutcome,
    payload?: ToolConfirmationPayload,
  ) => Promise<void>;
  /** @see ToolEditConfirmationDetails.hideAlwaysAllow */
  hideAlwaysAllow?: boolean;
  prompt: string;
  /** Display the prompt literally instead of interpreting inline Markdown. */
  renderPromptAsPlainText?: boolean;
  urls?: string[];
  /** Auto-Edit asks for this call instead of approving it. */
  autoEditAsks?: boolean;
  /** Permission rules for persistence, e.g. 'WebFetch(example.com)'. */
  permissionRules?: string[];
}

export interface AutoModeFallbackConfirmation {
  /** Plan may use Auto for review, but approval must not leave Plan. */
  inPlan?: true;
  reason:
    | 'classifier_blocked_retry'
    | 'classifier_unavailable'
    | 'consecutive_block'
    | 'consecutive_unavailable'
    | 'total_denial'
    | 'external_write'
    | 'external_read'
    | 'external_directory'
    // A human-only safety floor, currently the `git commit --amend` guard.
    | 'safety_check';
  message: string;
  detail?: string;
}

export type ToolCallConfirmationDetails = (
  | ToolEditConfirmationDetails
  | ToolExecuteConfirmationDetails
  | ToolMcpConfirmationDetails
  | ToolInfoConfirmationDetails
  | ToolPlanConfirmationDetails
  | ToolAskUserQuestionConfirmationDetails
) & {
  /** Allow saving this exact hook approval without creating a general skill rule. */
  canTrustSkillHooks?: boolean;
  /** Explains why an AUTO-mode call was routed to manual confirmation. */
  autoModeFallback?: AutoModeFallbackConfirmation;
  /**
   * Called instead of onConfirm for an automatic permission grant. This lets
   * tools distinguish it from an explicit human approval at execution time.
   */
  onAutoConfirm?: (approvalMode: ApprovalMode) => Promise<void>;
};

export interface ToolPlanConfirmationDetails {
  type: 'plan';
  title: string;
  canExecuteInSubSession?: boolean;
  /** @see ToolEditConfirmationDetails.hideAlwaysAllow */
  hideAlwaysAllow?: boolean;
  plan: string;
  /** The approval mode that was active before entering plan mode (for display in the UI). */
  prePlanMode?: string;
  onConfirm: (
    outcome: ToolConfirmationOutcome,
    payload?: ToolConfirmationPayload,
  ) => Promise<void>;
}

export interface ToolAskUserQuestionConfirmationDetails {
  type: 'ask_user_question';
  title: string;
  questions: Array<{
    question: string;
    header: string;
    options: Array<{
      label: string;
      description: string;
      recommended?: boolean;
    }>;
    multiSelect?: boolean;
  }>;
  metadata?: {
    source?: string;
  };
  onConfirm: (
    outcome: ToolConfirmationOutcome,
    payload?: ToolConfirmationPayload,
  ) => Promise<void>;
}

/**
 * TODO:
 * 1. support explicit denied outcome
 * 2. support proceed with modified input
 */
export enum ToolConfirmationOutcome {
  ProceedOnce = 'proceed_once',
  /** Approve this call once and change the runtime session to Default mode. */
  ProceedOnceAndSwitchToDefault = 'proceed_once_and_switch_to_default',
  ProceedAlways = 'proceed_always',
  /** @deprecated Use ProceedAlwaysProject or ProceedAlwaysUser instead. */
  ProceedAlwaysServer = 'proceed_always_server',
  /** @deprecated Use ProceedAlwaysProject or ProceedAlwaysUser instead. */
  ProceedAlwaysTool = 'proceed_always_tool',
  /** Persist the permission rule to the project settings (workspace scope). */
  ProceedAlwaysProject = 'proceed_always_project',
  /** Persist the permission rule to the user settings (user scope). */
  ProceedAlwaysUser = 'proceed_always_user',
  ModifyWithEditor = 'modify_with_editor',
  /** Restore the approval mode that was active before entering plan mode. */
  RestorePrevious = 'restore_previous',
  Cancel = 'cancel',
}

export enum Kind {
  Read = 'read',
  Edit = 'edit',
  Delete = 'delete',
  Move = 'move',
  Search = 'search',
  Execute = 'execute',
  Think = 'think',
  Fetch = 'fetch',
  Agent = 'agent',
  Other = 'other',
}

// Function kinds that have side effects
export const MUTATOR_KINDS: Kind[] = [
  Kind.Edit,
  Kind.Delete,
  Kind.Move,
  Kind.Execute,
] as const;

/**
 * Tool kinds that are safe to execute concurrently (pure reads, no writes).
 * Kind.Think is excluded because some Think tools write to disk
 * (e.g., save_memory, todo_write).
 */
export const CONCURRENCY_SAFE_KINDS: ReadonlySet<Kind> = new Set([
  Kind.Read,
  Kind.Search,
  Kind.Fetch,
]);

export interface ToolLocation {
  // Absolute path to the file
  path: string;
  // Which line (if known)
  line?: number;
}
