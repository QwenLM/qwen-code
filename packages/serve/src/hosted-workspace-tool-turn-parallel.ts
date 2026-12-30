/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { FunctionDeclaration, Part } from '@google/genai';
import { convertToFunctionErrorResponse } from '@qwen-code/qwen-code-core/core/coreToolScheduler.js';
import {
  partitionByConcurrencySafety,
  type ConcurrencyBatch,
} from '@qwen-code/qwen-code-core/core/tool-concurrency-partition.js';
import type { ToolCallRequestInfo } from '@qwen-code/qwen-code-core/core/turn.js';
import { HTTP_MANAGED_SESSION_STORE_CONTRACT } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import type { ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type {
  ManagedToolCreatedPr,
  ToolResultEnvelope,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import type { ToolArtifact } from '@qwen-code/qwen-code-core/tools/tools.js';
import type { HostedDeliverablePublishContext } from './hosted-deliverable-publisher.js';
import {
  BROKER_CLAIM_WAIT_MS,
  HostedWorkspaceBrokerRejection,
  type HostedWorkspaceBroker,
} from './hosted-workspace-broker.js';
import {
  resolveHostedToolSpanMeta,
  type HostedToolSpanMeta,
  type HostedToolSpanTracker,
} from './hosted-workspace-tool-tracing.js';
import type { ManagedToolResultPayload } from './managed-runtime-tool-executor.js';

export const HOSTED_READONLY_TOOL_CONCURRENCY = 6;

export const HOSTED_READONLY_BROKER_TOOL_NAMES: ReadonlySet<string> = new Set([
  ToolNames.READ_FILE,
  ToolNames.GLOB,
  ToolNames.GREP,
  ToolNames.LS,
]);

const SIBLING_FAILURE_ABORT = Symbol('hosted-parallel-sibling-failure');

const HOSTED_GLOB_TRUNCATION_HINT =
  '\n---\n[Result truncated to fit the durable Session limit. Narrow the pattern or path.]';

export interface HostedConcurrencyCandidate {
  readonly call: ToolCallRequestInfo;
  readonly isShell: boolean;
  readonly inputDigest?: string;
  readonly mcp: boolean;
  readonly clientFiles?: boolean;
  readonly payloadJson: string;
  readonly inputBytes: Buffer;
  readonly digest: string;
  readonly runtimeCallId: string;
  readonly background: boolean;
  readonly monitoring: boolean;
  readonly agent: boolean;
  readonly workflow: boolean;
  readonly team: boolean;
  readonly message: boolean;
  readonly command: boolean;
  readonly skill: boolean;
  readonly planExit?: boolean;
  readonly question?: boolean;
  readonly todo?: boolean;
  readonly loop?: boolean;
  readonly cronCreate?: boolean;
  readonly cronList?: boolean;
  readonly cronDelete?: boolean;
  readonly memory?: boolean;
  readonly toolResult?: boolean;
  readonly spanMeta?: HostedToolSpanMeta;
  readonly input?: Record<string, unknown>;
}

export function isHostedReadOnlyBrokerRequest(
  request: HostedConcurrencyCandidate,
  refused: boolean,
): boolean {
  if (refused) return false;
  if (
    request.isShell ||
    request.mcp ||
    request.background ||
    request.monitoring ||
    request.agent ||
    request.workflow ||
    request.team ||
    request.message ||
    request.command ||
    request.skill ||
    request.planExit ||
    request.question ||
    request.todo ||
    request.loop ||
    request.cronCreate ||
    request.cronList ||
    request.cronDelete ||
    request.memory ||
    request.clientFiles ||
    request.toolResult
  ) {
    return false;
  }
  return HOSTED_READONLY_BROKER_TOOL_NAMES.has(request.call.name);
}

export function partitionHostedToolBatch<T>(
  items: readonly T[],
  isSafe: (item: T) => boolean,
  forceSerial: boolean,
): Array<ConcurrencyBatch<T>> {
  if (forceSerial) {
    return items.map((item) => ({ concurrent: false, calls: [item] }));
  }
  return partitionByConcurrencySafety([...items], isSafe);
}

export interface BoundedConcurrencyOptions {
  readonly concurrency: number;
  readonly signal?: AbortSignal;
  readonly abortOnError?: boolean;
}

export interface BoundedConcurrencySettled<R> {
  readonly values: Array<R | undefined>;
  readonly firstError?: { readonly index: number; readonly cause: unknown };
}

/**
 * Runs `worker` over `items` with bounded concurrency, initiating items
 * synchronously in ascending index order up to `concurrency`. On the first
 * non-abort failure, stops launching unstarted items, optionally aborts a
 * sibling AbortController, waits for every launched worker to settle so no
 * promise is orphaned, and reports the failure with the smallest index.
 */
export async function runBoundedConcurrencySettled<T, R>(
  items: readonly T[],
  worker: (
    item: T,
    index: number,
    signal: AbortSignal | undefined,
  ) => Promise<R>,
  options: BoundedConcurrencyOptions,
): Promise<BoundedConcurrencySettled<R>> {
  const count = items.length;
  const values = new Array<R | undefined>(count);
  if (count === 0) return { values };

  const limit = Math.max(1, Math.min(options.concurrency, count));
  const batchController = options.abortOnError
    ? new AbortController()
    : undefined;
  const itemSignal =
    options.signal && batchController
      ? AbortSignal.any([options.signal, batchController.signal])
      : (batchController?.signal ?? options.signal);

  const errors = new Map<number, unknown>();
  let hasFailure = false;
  let nextIndex = 0;

  const isAbortError = (cause: unknown): boolean =>
    (cause instanceof Error && cause.name === 'AbortError') ||
    (typeof cause === 'object' &&
      cause !== null &&
      'name' in cause &&
      (cause as { readonly name: unknown }).name === 'AbortError');

  const isSiblingAbortError = (cause: unknown): boolean => {
    if (cause === SIBLING_FAILURE_ABORT) return true;
    return (
      batchController?.signal.aborted === true &&
      batchController.signal.reason === SIBLING_FAILURE_ABORT &&
      !options.signal?.aborted &&
      isAbortError(cause)
    );
  };

  const runWorker = async (): Promise<void> => {
    while (!hasFailure && nextIndex < count) {
      const index = nextIndex++;
      try {
        values[index] = await worker(items[index]!, index, itemSignal);
      } catch (cause) {
        if (!isSiblingAbortError(cause)) {
          errors.set(index, cause);
          if (!hasFailure) {
            hasFailure = true;
            batchController?.abort(SIBLING_FAILURE_ABORT);
          }
        }
      }
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runWorker()));

  let firstError:
    | { readonly index: number; readonly cause: unknown }
    | undefined;
  for (const [index, cause] of errors) {
    if (firstError === undefined || index < firstError.index) {
      firstError = { index, cause };
    }
  }
  return { values, firstError };
}

export function hostedReadRangeGuidance(resident: boolean): string {
  return resident
    ? ' Request a smaller offset/limit range.'
    : ' Request a smaller offset/limit range for text, or a smaller pages range for PDFs.';
}

/**
 * Keeps the longest whole-line prefix of a glob result that fits, followed by
 * a narrowing hint. Returns undefined when the response has no text output to
 * truncate or even the empty list does not fit.
 */
export function truncateHostedGlobResponse(
  parts: Part[],
  fits: (candidate: Part[]) => boolean,
): Part[] | undefined {
  const functionResponse = parts[0]?.functionResponse;
  const response = functionResponse?.response as
    | Record<string, unknown>
    | undefined;
  const output = response?.['output'];
  if (!functionResponse || !response || typeof output !== 'string')
    return undefined;
  const lines = output.split('\n');
  while (lines.length > 0) {
    const candidate: Part[] = [
      {
        functionResponse: {
          ...functionResponse,
          response: {
            ...response,
            output: lines.join('\n') + HOSTED_GLOB_TRUNCATION_HINT,
            outputTruncated: true,
          },
        },
      },
    ];
    if (fits(candidate)) return candidate;
    lines.pop();
  }
  return undefined;
}

export interface HostedFormattedBrokerToolResult {
  readonly converted: Part[];
  readonly outcome: Buffer;
  readonly artifacts?: readonly ToolArtifact[];
  readonly createdPrs?: readonly ManagedToolCreatedPr[];
}

export function formatHostedBrokerToolResult(params: {
  readonly call: Pick<ToolCallRequestInfo, 'name' | 'callId'>;
  readonly executionCallId: string;
  readonly result: ManagedToolResultPayload;
  readonly shellResult?: ToolResultEnvelope;
  readonly hasReceipt: boolean;
  readonly residentWorkspace: boolean;
  readonly model: string;
  readonly toFunctionResponse: (
    toolName: string,
    callId: string,
    parts: Part[],
  ) => Part[];
  readonly fitsInline: (
    type: 'assistant' | 'tool_result',
    parts: Part[],
    model: string,
  ) => boolean;
}): HostedFormattedBrokerToolResult {
  const {
    call,
    executionCallId,
    result,
    shellResult,
    hasReceipt,
    residentWorkspace,
    model,
    toFunctionResponse,
    fitsInline,
  } = params;
  const responseParts = result.responseParts as Part[];
  if (
    responseParts.some(
      (part) =>
        !part ||
        typeof part !== 'object' ||
        (typeof part.text !== 'string' && !part.inlineData && !part.fileData),
    )
  )
    throw new Error('Runtime returned an unsupported tool result.');
  const modelParts = shellResult?.capture?.previewTruncated
    ? [
        {
          text: `Shell execution: ${shellResult.executionStatus}. Output preview is truncated. Complete stdout and stderr are retained in the Session result.`,
        },
        ...responseParts,
      ]
    : responseParts;
  let converted =
    result.executionStatus === 'success'
      ? toFunctionResponse(call.name, call.callId, modelParts)
      : convertToFunctionErrorResponse(
          call.name,
          call.callId,
          modelParts,
          result.executionStatus === 'not_started' &&
            result.error?.type === 'managed_mcp_binding_conflict'
            ? 'The MCP connection was replaced, so this tool was not started. Call it again.'
            : (result.error?.message ??
                `Runtime tool ${result.executionStatus}.`),
        );
  const response = converted[0]?.functionResponse;
  if (!response || converted.length !== 1)
    throw new Error('Runtime result cannot be represented durably.');
  response.response = {
    ...response.response,
    executionStatus: result.executionStatus,
    ...(result.error ? { runtimeError: result.error } : {}),
    ...(shellResult ? { capture: shellResult.capture } : {}),
  };
  let outcome = Buffer.from(
    JSON.stringify({ executionCallId, ...converted[0] }),
  );
  if (
    outcome.byteLength >
      HTTP_MANAGED_SESSION_STORE_CONTRACT.maxInlineResourceBytes ||
    !fitsInline('tool_result', converted, model)
  ) {
    // A glob result is a path list: keep the prefix that fits rather
    // than omitting the whole result, so the model can narrow and retry.
    if (call.name === 'glob') {
      const fits = (candidate: Part[]) =>
        Buffer.byteLength(
          JSON.stringify({ executionCallId, ...candidate[0] }),
        ) <= HTTP_MANAGED_SESSION_STORE_CONTRACT.maxInlineResourceBytes &&
        fitsInline('tool_result', candidate, model);
      const truncated = truncateHostedGlobResponse(converted, fits);
      if (truncated) {
        converted = truncated;
        outcome = Buffer.from(
          JSON.stringify({ executionCallId, ...converted[0] }),
        );
      }
    }
  }
  if (
    outcome.byteLength >
      HTTP_MANAGED_SESSION_STORE_CONTRACT.maxInlineResourceBytes ||
    !fitsInline('tool_result', converted, model)
  ) {
    if (hasReceipt)
      throw new Error(
        'Admitted Shell result exceeds the inline Session Store limit.',
      );
    converted = [
      {
        functionResponse: {
          id: call.callId,
          name: call.name,
          response: {
            error:
              `Tool execution settled as ${result.executionStatus}, but its output exceeds the ${HTTP_MANAGED_SESSION_STORE_CONTRACT.maxInlineResourceBytes}-byte durable Session limit and was omitted.` +
              (call.name === 'read_file'
                ? hostedReadRangeGuidance(residentWorkspace)
                : ''),
            executionStatus: result.executionStatus,
            outputOmitted: true,
          },
        },
      },
    ];
    outcome = Buffer.from(JSON.stringify({ executionCallId, ...converted[0] }));
  }
  const rawCreatedPrs = shellResult?.createdPrs ?? result.createdPrs;
  return {
    converted,
    outcome,
    artifacts:
      result.executionStatus === 'success' &&
      Array.isArray(result.artifacts) &&
      result.artifacts.length > 0
        ? result.artifacts
        : undefined,
    createdPrs:
      result.executionStatus === 'success' &&
      Array.isArray(rawCreatedPrs) &&
      rawCreatedPrs.length > 0
        ? rawCreatedPrs
        : undefined,
  };
}

export interface HostedPreparedReadOnlyArtifacts {
  readonly routeRef: ManagedSessionDurableRef;
  readonly executionCallId?: string;
  readonly toolDefinitionRef?: ManagedSessionDurableRef;
  readonly conflictRefusal?: string;
}

/**
 * Publishes any missing `managed-tool-input` and `managed-tool-definition`
 * resources for a captured native batch in bounded-concurrency waves, updating
 * `inputRefs` and `definitionRefs` in ascending ordinal order.
 */
export async function publishHostedBatchResources<
  T extends Pick<HostedConcurrencyCandidate, 'call' | 'inputBytes'>,
>(params: {
  readonly requests: readonly T[];
  readonly inputRefs: Map<number, ManagedSessionDurableRef>;
  readonly definitionRefs: Map<number, ManagedSessionDurableRef>;
  readonly declarations: readonly FunctionDeclaration[];
  readonly publishResource: (
    kind: string,
    bytes: Buffer,
  ) => Promise<ManagedSessionDurableRef>;
  readonly concurrency?: number;
}): Promise<void> {
  const {
    requests,
    inputRefs,
    definitionRefs,
    declarations,
    publishResource,
    concurrency = HOSTED_READONLY_TOOL_CONCURRENCY,
  } = params;

  const missingInputs: number[] = [];
  for (let ordinal = 0; ordinal < requests.length; ordinal++) {
    if (!inputRefs.has(ordinal)) missingInputs.push(ordinal);
  }
  if (missingInputs.length > 0) {
    const published = await runBoundedConcurrencySettled(
      missingInputs,
      (ordinal) =>
        publishResource('managed-tool-input', requests[ordinal]!.inputBytes),
      { concurrency },
    );
    for (let i = 0; i < missingInputs.length; i++) {
      const ref = published.values[i];
      if (ref) inputRefs.set(missingInputs[i]!, ref);
    }
    if (published.firstError !== undefined) {
      throw published.firstError.cause;
    }
  }

  const missingDefinitions: number[] = [];
  for (let ordinal = 0; ordinal < requests.length; ordinal++) {
    if (!definitionRefs.has(ordinal)) missingDefinitions.push(ordinal);
  }
  if (missingDefinitions.length > 0) {
    const published = await runBoundedConcurrencySettled(
      missingDefinitions,
      (ordinal) =>
        publishResource(
          'managed-tool-definition',
          Buffer.from(
            JSON.stringify(
              declarations.find(
                (tool) => tool.name === requests[ordinal]!.call.name,
              ),
            ),
          ),
        ),
      { concurrency },
    );
    for (let i = 0; i < missingDefinitions.length; i++) {
      const ref = published.values[i];
      if (ref) definitionRefs.set(missingDefinitions[i]!, ref);
    }
    if (published.firstError !== undefined) {
      throw published.firstError.cause;
    }
  }
}

/**
 * Parallelizes the independent I/O of a contiguous read-only preparation run
 * in three ordered waves:
 *   1. `resources.publish('managed-tool-input', ...)` for missing inputRefs;
 *   2. `broker.prepare(...)` launched synchronously in ascending ordinal order
 *      (recording every succeeded reservation into `reserved` before rethrowing
 *      any fatal error so the caller's catch block cancels them all);
 *   3. `resources.publish('managed-tool-definition', ...)` only for ordinals
 *      that were not refused with 409 `runtime_execution_conflict`.
 *
 * Durable journal appends (`tool.intent`) and `bindings` remain serial in
 * ascending ordinal order in the caller.
 */
export async function prepareHostedReadOnlyRun<
  T extends HostedConcurrencyCandidate,
>(params: {
  readonly items: ReadonlyArray<{
    readonly ordinal: number;
    readonly request: T;
  }>;
  readonly inputRefs: ReadonlyMap<number, ManagedSessionDurableRef>;
  readonly definitionRefs: ReadonlyMap<number, ManagedSessionDurableRef>;
  readonly reserved: Map<number, string>;
  readonly declarations: readonly FunctionDeclaration[];
  readonly confined: boolean;
  readonly promptId: string;
  readonly publishResource: (
    kind: string,
    bytes: Buffer,
  ) => Promise<ManagedSessionDurableRef>;
  readonly broker: Pick<HostedWorkspaceBroker, 'prepare'>;
  readonly signal: AbortSignal;
  readonly concurrency?: number;
}): Promise<Map<number, HostedPreparedReadOnlyArtifacts>> {
  const {
    items,
    inputRefs,
    definitionRefs,
    reserved,
    declarations,
    confined,
    promptId,
    publishResource,
    broker,
    signal,
    concurrency = HOSTED_READONLY_TOOL_CONCURRENCY,
  } = params;

  const wave1 = await runBoundedConcurrencySettled(
    items,
    async ({ ordinal, request }) =>
      inputRefs.get(ordinal) ??
      (await publishResource('managed-tool-input', request.inputBytes)),
    { concurrency },
  );
  if (wave1.firstError !== undefined) {
    throw wave1.firstError.cause;
  }

  type PrepareOutcome =
    | { readonly executionCallId: string }
    | { readonly conflictRefusal: string };

  const wave2 = await runBoundedConcurrencySettled<
    { readonly ordinal: number; readonly request: T },
    PrepareOutcome
  >(
    items,
    async ({ request }) => {
      try {
        const executionCallId = await broker.prepare(
          request.runtimeCallId,
          request.digest,
          confined ? undefined : request.inputDigest,
          promptId,
          signal,
        );
        return { executionCallId };
      } catch (cause) {
        if (
          !(cause instanceof HostedWorkspaceBrokerRejection) ||
          cause.status !== 409 ||
          cause.code !== 'runtime_execution_conflict'
        ) {
          throw cause;
        }
        return {
          conflictRefusal:
            'Runtime refused this execution reservation before dispatch: ' +
            (cause.reason ?? cause.message).slice(0, 512),
        };
      }
    },
    { concurrency },
  );

  // Record every reservation the Broker actually created before propagating
  // any fatal error so the caller's catch block cancels all of them.
  for (let i = 0; i < items.length; i++) {
    const outcome = wave2.values[i];
    if (outcome && 'executionCallId' in outcome) {
      reserved.set(items[i]!.ordinal, outcome.executionCallId);
    }
  }
  if (wave2.firstError !== undefined) {
    throw wave2.firstError.cause;
  }

  const nonRefusedIndices: number[] = [];
  for (let i = 0; i < items.length; i++) {
    const outcome = wave2.values[i]!;
    if ('executionCallId' in outcome) nonRefusedIndices.push(i);
  }

  const wave3 = await runBoundedConcurrencySettled(
    nonRefusedIndices,
    async (itemIndex) => {
      const { ordinal, request } = items[itemIndex]!;
      return (
        definitionRefs.get(ordinal) ??
        (await publishResource(
          'managed-tool-definition',
          Buffer.from(
            JSON.stringify(
              declarations.find((tool) => tool.name === request.call.name),
            ),
          ),
        ))
      );
    },
    { concurrency },
  );
  if (wave3.firstError !== undefined) {
    throw wave3.firstError.cause;
  }

  const definitionByItemIndex = new Map<number, ManagedSessionDurableRef>();
  for (let j = 0; j < nonRefusedIndices.length; j++) {
    definitionByItemIndex.set(nonRefusedIndices[j]!, wave3.values[j]!);
  }

  const results = new Map<number, HostedPreparedReadOnlyArtifacts>();
  for (let i = 0; i < items.length; i++) {
    const { ordinal } = items[i]!;
    const routeRef = wave1.values[i]!;
    const outcome = wave2.values[i]!;
    if ('conflictRefusal' in outcome) {
      results.set(ordinal, {
        routeRef,
        conflictRefusal: outcome.conflictRefusal,
      });
    } else {
      results.set(ordinal, {
        routeRef,
        executionCallId: outcome.executionCallId,
        toolDefinitionRef: definitionByItemIndex.get(i)!,
      });
    }
  }
  return results;
}

/**
 * Executes a contiguous read-only run concurrently against the Runtime Broker
 * with bounded concurrency, then commits durable tool outcomes, measurements,
 * `tool_result` journal records, `await_runtime` resolutions, `responses`, and
 * deliverables strictly in original batch index order.
 */
export async function executeHostedReadOnlyRun<
  T extends HostedConcurrencyCandidate,
>(params: {
  readonly items: ReadonlyArray<{
    readonly index: number;
    readonly request: T;
  }>;
  readonly reserved: ReadonlyMap<number, string>;
  readonly signal: AbortSignal;
  readonly promptId: string;
  readonly hasMcp: boolean;
  readonly broker: Pick<HostedWorkspaceBroker, 'execute'>;
  readonly toolSpans: HostedToolSpanTracker;
  readonly formatResult: (
    request: T,
    executionCallId: string,
    result: ManagedToolResultPayload,
  ) => HostedFormattedBrokerToolResult;
  readonly publishOutcome: (bytes: Buffer) => Promise<ManagedSessionDurableRef>;
  readonly recordToolMeasurements: (
    executionCallId: string,
    outcomeRef: ManagedSessionDurableRef,
  ) => Promise<void>;
  readonly commitToolResult: (parts: Part[]) => Promise<void>;
  readonly resolveAwaitRuntime: (
    executionCallId: string,
    outcomeRef: ManagedSessionDurableRef,
  ) => Promise<void>;
  readonly publishDeliverables: (
    context: HostedDeliverablePublishContext,
    artifacts: readonly ToolArtifact[],
    signal?: AbortSignal,
  ) => Promise<void>;
  readonly responses: Part[];
  readonly concurrency?: number;
}): Promise<void> {
  const {
    items,
    reserved,
    signal,
    promptId,
    hasMcp,
    broker,
    toolSpans,
    formatResult,
    publishOutcome,
    recordToolMeasurements,
    commitToolResult,
    resolveAwaitRuntime,
    publishDeliverables,
    responses,
    concurrency = HOSTED_READONLY_TOOL_CONCURRENCY,
  } = params;

  const settled = await runBoundedConcurrencySettled(
    items,
    async ({ index, request }, _slot, itemSignal) => {
      const executionCallId = reserved.get(index)!;
      const effectiveSignal = itemSignal ?? signal;
      let formatted: HostedFormattedBrokerToolResult | undefined;
      await toolSpans.runExecution(
        request.call,
        effectiveSignal,
        async () => {
          const result = await broker.execute(
            executionCallId,
            request.payloadJson,
            effectiveSignal,
            hasMcp ? 630_000 : undefined,
            hasMcp,
            false,
            BROKER_CLAIM_WAIT_MS,
          );
          formatted = formatResult(request, executionCallId, result);
        },
        () => formatted?.converted ?? [],
        resolveHostedToolSpanMeta(request),
      );
      return { request, executionCallId, formatted: formatted! };
    },
    { concurrency, signal, abortOnError: true },
  );

  if (settled.firstError !== undefined) {
    throw settled.firstError.cause;
  }

  for (const item of settled.values) {
    const { request, executionCallId, formatted } = item!;
    const outcomeRef = await publishOutcome(formatted.outcome);
    await recordToolMeasurements(executionCallId, outcomeRef);
    await commitToolResult(formatted.converted);
    await resolveAwaitRuntime(executionCallId, outcomeRef);
    responses.push(...formatted.converted);
    if (formatted.artifacts && formatted.artifacts.length > 0) {
      await publishDeliverables(
        {
          promptId,
          toolCallId: request.call.callId,
          toolName: request.call.name,
          source: 'tool',
        },
        formatted.artifacts,
        signal,
      );
    }
  }
}
