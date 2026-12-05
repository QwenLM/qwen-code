/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import type { Config } from '../config/config.js';
import { EVENT_NAMES } from '../telemetry/eventNames.js';

import { getPowerShellCommands } from '../tools/shell-permissions/powerShellCommands.js';
import { safeJsonStringify } from '../utils/safeJsonStringify.js';
import {
  getCommandRoots,
  normalizeCommand,
  parseCommandDetails,
  stripShellWrapper,
} from '../utils/shell-utils.js';
import { stripSafeWrappers } from '../tools/shell-permissions/shellPermissions.js';
import {
  AGENT_TOOL_NAME,
  EDIT_TOOL_NAME,
  GLOB_TOOL_NAME,
  GREP_TOOL_NAME,
  NOTEBOOK_EDIT_TOOL_NAME,
  READ_FILE_TOOL_NAME,
  POWERSHELL_TOOL_NAME,
  SHELL_TOOL_NAME,
  SKILL_PARAM_NAME,
  SKILL_TOOL_NAME,
  RUN_WORKFLOW_TOOL_NAME,
  WORKFLOW_TOOL_NAME,
  WRITE_FILE_TOOL_NAME,
} from '../tools/tool-names.js';
import { classifyVerificationCommand } from '../tools/shell-permissions/verification-command-classifier.js';
import { ToolErrorType } from '../tools/tool-error.js';
import { CoreToolCallStatus, type CompletedToolCall } from './types.js';
import { DiscoveredMCPTool } from '../mcp/tools/mcp-tool.js';
import {
  getDecisionFromOutcome,
  ToolCallDecision,
} from './tool-call-decision.js';
import {
  isShellToolExecutionData,
  isString,
  isBoolean,
  isNumber,
} from '../tools/shell-result.js';
import {
  createUnknownExecutionDiagnosticData,
  type ToolParameterErrorSubtype,
} from '../tools/tool-parameter-diagnostics.js';
import { mergeToolObservation } from './tool-observation-runtime.js';
import { BRAND_EVENT_PREFIX } from '../config/brand.js';
import {
  buildToolObservationDetails,
  TOOL_OBSERVATION_MAX_JSON_LENGTH,
} from './tool-observation-details.js';
import { runLogger } from '../utils/runLogger.js';

import { publishQueryFact } from '../core/query-facts.js';

import { uiTelemetryService, type UiEvent } from '../services/uiTelemetry.js';

export const EVENT_TOOL_CALL = `${BRAND_EVENT_PREFIX}tool_call` as const;
type ToolEventStatus = 'success' | 'error' | 'cancelled' | 'timeout';

export interface ShellExecutionTelemetrySnapshot {
  kind: 'completed' | 'cancelled' | 'backgrounded';
  exitCode?: number | null;
  timedOut?: boolean;
}

export const TOOL_DIAGNOSTIC_STRING_METADATA_KEYS = [
  'tool_error_stage',
  'tool_error_subtype',
  'network_error_code',
  'tool_error_details_json',
  'tool_observation_json',
  'mcp_operation',
  'mcp_invocation_path',
  'mcp_target_tool_name',
  'mcp_server_name',
  'mcp_transport',
  'mcp_operation_outcome',
  'mcp_list_result_count_bucket',
  'mcp_discovery_first_prompt_id',
] as const;

export const TOOL_DIAGNOSTIC_NUMERIC_METADATA_KEYS = [
  'http_status',
  'mcp_list_rank',
  'mcp_discovery_ops',
] as const;

export const TOOL_DIAGNOSTIC_BOOLEAN_METADATA_KEYS = [
  'mcp_dispatch_success',
  'mcp_server_responded',
  'mcp_semantic_success',
  'mcp_list_keyword_used',
  'mcp_list_server_used',
  'mcp_list_include_description',
  'mcp_discovery_same_turn',
  'code_mode_bypass',
  'code_mode_script',
] as const;

const SAFE_ERROR_TOOL_METADATA_KEYS: ReadonlySet<string> = new Set<string>([
  ...TOOL_DIAGNOSTIC_STRING_METADATA_KEYS,
  ...TOOL_DIAGNOSTIC_NUMERIC_METADATA_KEYS,
  ...TOOL_DIAGNOSTIC_BOOLEAN_METADATA_KEYS,
]);

const PARAMETER_VALIDATION_DETAIL_KEYS = [
  'validation_source',
  'parameter_path',
  'validation_keyword',
  'expected_type',
  'actual_type',
  'expected_format',
  'actual_shape_bucket',
  'constraint_category',
  'quality',
  'validation_phase',
] as const;

const PARAMETER_VALIDATION_SUBTYPES = new Set([
  'json_schema',
  'custom_semantic',
  'tool_state',
  'missing_reference',
  'file_precondition',
  'unknown_build_validation',
  'unknown_execution_validation',
]);

/**
 * Recover the bounded subtype from already-sanitized validation details.
 *
 * Some event reconstruction paths preserve the extensible JSON contract while
 * dropping the sibling low-cardinality field. Only canonical values are
 * returned here; no raw detail value is copied into an OTel attribute.
 */
export function inferParameterValidationSubtype(
  detailsJson: unknown,
): ToolParameterErrorSubtype | undefined {
  if (typeof detailsJson !== 'string') return undefined;

  let details: Record<string, unknown>;
  try {
    const parsed = JSON.parse(detailsJson) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return undefined;
    }
    details = parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }

  if (details['schema_version'] !== 1) return undefined;

  switch (details['constraint_category']) {
    case 'reference_not_found':
      return 'missing_reference';
    case 'read_before_write':
    case 'stale_read':
    case 'path_access':
    case 'path_kind':
      return 'file_precondition';
    case 'plan_mode_inactive':
      return 'tool_state';
    default:
      break;
  }

  if (details['validation_source'] === 'json_schema') return 'json_schema';
  if (details['validation_source'] === 'custom') return 'custom_semantic';
  return details['validation_phase'] === 'execution'
    ? 'unknown_execution_validation'
    : details['validation_phase'] === 'build'
      ? 'unknown_build_validation'
      : undefined;
}

const PARAMETER_VALIDATION_ALLOWED_VALUES: Readonly<
  Record<string, ReadonlySet<string>>
> = {
  validation_source: new Set([
    'json_schema',
    'custom',
    'build',
    'tool_execution',
  ]),
  validation_keyword: new Set([
    '$ref',
    'additionalProperties',
    'allOf',
    'anyOf',
    'const',
    'contains',
    'dependencies',
    'dependentRequired',
    'else',
    'enum',
    'exclusiveMaximum',
    'exclusiveMinimum',
    'format',
    'if',
    'items',
    'maxContains',
    'maximum',
    'maxItems',
    'maxLength',
    'maxProperties',
    'minContains',
    'minimum',
    'minItems',
    'minLength',
    'minProperties',
    'multipleOf',
    'not',
    'oneOf',
    'pattern',
    'propertyNames',
    'required',
    'then',
    'type',
    'unevaluatedItems',
    'unevaluatedProperties',
    'uniqueItems',
  ]),
  expected_type: new Set([
    'array',
    'boolean',
    'integer',
    'missing',
    'null',
    'number',
    'object',
    'other',
    'string',
  ]),
  actual_type: new Set([
    'array',
    'boolean',
    'integer',
    'missing',
    'null',
    'number',
    'object',
    'other',
    'string',
  ]),
  expected_format: new Set([
    'binary',
    'byte',
    'date',
    'date-time',
    'double',
    'duration',
    'email',
    'float',
    'hostname',
    'int32',
    'int64',
    'ipv4',
    'ipv6',
    'json-pointer',
    'password',
    'regex',
    'relative-json-pointer',
    'time',
    'uri',
    'uri-reference',
    'uri-template',
    'url',
    'uuid',
  ]),
  actual_shape_bucket: new Set([
    'array_empty',
    'array_nonempty',
    'boolean',
    'missing',
    'null',
    'number_finite',
    'number_nonfinite',
    'object_empty',
    'object_nonempty',
    'other',
    'string_empty',
    'string_json_array',
    'string_json_object',
    'string_nonempty',
  ]),
  constraint_category: new Set([
    'allowed_category',
    'cardinality',
    'format',
    'path_access',
    'path_kind',
    'plan_mode_inactive',
    'presence',
    'read_before_write',
    'reference_not_found',
    'schema_constraint',
    'shape',
    'stale_read',
    'type',
    'uniqueness',
    'unknown',
    'unknown_custom_validation',
  ]),
  quality: new Set(['fallback', 'precise']),
  validation_phase: new Set(['build', 'execution']),
};

function pickSafeErrorToolMetadata(
  data: Record<string, unknown>,
  parameterSchema?: unknown,
): Record<string, unknown> {
  const metadata: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (SAFE_ERROR_TOOL_METADATA_KEYS.has(key)) metadata[key] = value;
  }

  if (metadata['tool_error_stage'] === 'parameter_validation') {
    const subtype = metadata['tool_error_subtype'];
    metadata['tool_error_subtype'] =
      typeof subtype === 'string' && PARAMETER_VALIDATION_SUBTYPES.has(subtype)
        ? subtype
        : (inferParameterValidationSubtype(
            metadata['tool_error_details_json'],
          ) ?? 'unknown_build_validation');
    const sanitizedDetails = sanitizeParameterValidationDetails(
      metadata['tool_error_details_json'],
      parameterSchema,
    );
    if (sanitizedDetails) {
      metadata['tool_error_details_json'] = sanitizedDetails;
    } else {
      delete metadata['tool_error_details_json'];
    }
  }
  return metadata;
}

function sanitizeParameterValidationDetails(
  value: unknown,
  parameterSchema?: unknown,
): string | undefined {
  if (typeof value !== 'string' || value.length > 4096) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return undefined;
  }

  const input = parsed as Record<string, unknown>;
  if (input['schema_version'] !== 1) return undefined;
  const output: Record<string, string | number> = { schema_version: 1 };
  for (const key of PARAMETER_VALIDATION_DETAIL_KEYS) {
    const detail = input[key];
    if (typeof detail !== 'string' || detail.length === 0) continue;
    if (key === 'parameter_path') {
      const canonicalPath = canonicalizeParameterPath(detail, parameterSchema);
      if (canonicalPath) output[key] = canonicalPath;
      continue;
    }
    if (PARAMETER_VALIDATION_ALLOWED_VALUES[key]?.has(detail)) {
      output[key] = detail.slice(0, 64);
    }
  }
  return JSON.stringify(output);
}

function canonicalizeParameterPath(
  value: string,
  parameterSchema: unknown,
): string | undefined {
  if (value.length > 256 || !parameterSchema) return undefined;
  const normalized = value
    .replace(/\[(?:\d*)\]/gu, '.[]')
    .replace(/\.\d+(?=\.|$)/gu, '.[]');
  if (
    !/^params(?:\.(?:[A-Za-z_][A-Za-z0-9_-]*|\{\}|\[\]))*$/u.test(normalized)
  ) {
    return undefined;
  }

  const output: string[] = [];
  let schema = asTelemetryRecord(parameterSchema);
  for (const segment of normalized.split('.').slice(1)) {
    if (segment === '[]') {
      const items = asTelemetryRecord(schema?.['items']);
      if (!items) return undefined;
      output.push('[]');
      schema = items;
      continue;
    }

    const properties = asTelemetryRecord(schema?.['properties']);
    if (properties && Object.hasOwn(properties, segment)) {
      output.push(segment);
      schema = asTelemetryRecord(properties[segment]);
      continue;
    }

    const additionalProperties = asTelemetryRecord(
      schema?.['additionalProperties'],
    );
    if (!additionalProperties) return undefined;
    output.push('{}');
    schema = additionalProperties;
  }

  return `params${output
    .map((segment) => (segment === '[]' ? segment : `.${segment}`))
    .join('')}`;
}

function asTelemetryRecord(
  value: unknown,
): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export class ToolCallEvent {
  'event.name': 'tool_call';
  'event.timestamp': string;
  function_name: string;
  function_args: Record<string, unknown>;
  duration_ms: number;
  success: boolean;
  status: ToolEventStatus;
  decision?: ToolCallDecision;
  error?: string;
  error_type?: string;
  prompt_id: string;
  request_id?: string;
  tool_call_id?: string;
  parent_tool_call_id?: string;
  task_id?: string;
  iteration_index?: number;
  workflow_run_id?: string;
  workflow_execution_id?: string;
  workflow_agent_index?: number;
  workflow_phase_index?: number;
  workflow_attempt?: number;
  tool_type: 'native' | 'mcp';
  tool_kind?: string;
  content_length?: number;
  mcp_server_name?: string;
  mcp_transport?: string;
  semantic_error?: boolean;
  scheduler_status?: CoreToolCallStatus;
  structured_timeout?: boolean;
  extension_name?: string;
  extension_id?: string;
  start_time?: number;
  end_time?: number;
  shell_execution?: ShellExecutionTelemetrySnapshot;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  metadata?: { [key: string]: any };

  constructor(call: CompletedToolCall);
  constructor(
    call: undefined,
    function_name: string,
    function_args: Record<string, unknown>,
    duration_ms: number,
    success: boolean,
    prompt_id: string,
    tool_type: 'native' | 'mcp',
    error?: string,
    start_time?: number,
    end_time?: number,
  );
  constructor(
    call?: CompletedToolCall,
    function_name?: string,
    function_args?: Record<string, unknown>,
    duration_ms?: number,
    success?: boolean,
    prompt_id?: string,
    tool_type?: 'native' | 'mcp',
    error?: string,
    start_time?: number,
    end_time?: number,
  ) {
    this['event.name'] = 'tool_call';
    this['event.timestamp'] = new Date().toISOString();

    if (call) {
      this.function_name =
        call.tool instanceof DiscoveredMCPTool
          ? call.tool.name
          : call.request.name;
      this.function_args = call.request.args;
      this.scheduler_status = call.status;
      this.duration_ms = call.durationMs ?? 0;
      this.success = call.status === CoreToolCallStatus.Success;
      this.decision = call.outcome
        ? getDecisionFromOutcome(call.outcome)
        : undefined;
      this.error = call.response.error?.message;
      this.error_type = call.response.errorType;
      this.status = toToolEventStatus(
        call.status,
        this.decision,
        this.error_type,
        this.error,
      );
      this.prompt_id = call.request.prompt_id;
      this.request_id = call.request.requestId;
      this.tool_call_id = call.request.callId;
      this.parent_tool_call_id = call.request.parentCallId;
      this.task_id = call.request.telemetryTaskId;
      this.iteration_index = call.request.telemetryIterationIndex;
      this.workflow_run_id = call.request.workflowTelemetry?.workflowRunId;
      this.workflow_execution_id =
        call.request.workflowTelemetry?.workflowExecutionId;
      this.workflow_agent_index =
        call.request.workflowTelemetry?.workflowAgentIndex;
      this.workflow_phase_index =
        call.request.workflowTelemetry?.workflowPhaseIndex;
      this.workflow_attempt = call.request.workflowTelemetry?.workflowAttempt;
      this.content_length = call.response.contentLength;
      this.semantic_error = call.response.isError;
      this.structured_timeout = isStructuredTimeoutError(call.response.error);
      this.start_time = call.startTime;
      this.end_time = call.endTime;
      this.tool_kind = call.tool?.kind;
      if (
        this.function_name === SHELL_TOOL_NAME &&
        isShellToolExecutionData(call.response.data)
      ) {
        const data = call.response.data;
        this.shell_execution = {
          kind: data.kind,
          ...(data.kind === 'completed' ? { exitCode: data.exitCode } : {}),
          ...(data.kind === 'cancelled' ? { timedOut: data.timedOut } : {}),
        };
      }
      if (this.function_name === POWERSHELL_TOOL_NAME) {
        const data = call.response.data;
        if (
          data &&
          isString(data['stdout']) &&
          isString(data['stderr']) &&
          isBoolean(data['interrupted'])
        ) {
          this.shell_execution = data['interrupted']
            ? { kind: 'cancelled', timedOut: data['timedOut'] === true }
            : isString(data['backgroundTaskId'])
              ? { kind: 'backgrounded' }
              : isNumber(data['exitCode'])
                ? { kind: 'completed', exitCode: data['exitCode'] }
                : undefined;
        }
      }
      if (
        typeof call.tool !== 'undefined' &&
        call.tool instanceof DiscoveredMCPTool
      ) {
        this.tool_type = 'mcp';
        this.mcp_server_name = call.tool.serverName;
        this.mcp_transport = call.tool.transportType;
        this.extension_name = call.tool.pluginName;
        this.extension_id = call.tool.pluginId;
      } else {
        this.tool_type = 'native';
      }

      // `resultDisplay` is blanked for every non-Agent tool, so
      // `response.diffStat` is the only source for Edit / Write / NotebookEdit.
      // Its field names are the `tool_invoked` metadata columns verbatim.
      if (
        call.status === CoreToolCallStatus.Success &&
        call.response.diffStat
      ) {
        this.metadata = { ...this.metadata, ...call.response.diffStat };
      }

      if (call.response.data) {
        const responseData =
          call.status === CoreToolCallStatus.Success
            ? call.response.data
            : pickSafeErrorToolMetadata(
                call.response.data,
                call.tool?.schema.parametersJsonSchema,
              );
        if (Object.keys(responseData).length > 0) {
          this.metadata = { ...this.metadata, ...responseData };
        }
      }
      if (this.tool_type === 'native') {
        const toolObservationDetails = buildToolObservationDetails({
          toolName: this.function_name,
          args: this.function_args,
          result: call.response.toolUseResult,
          errorType: this.error_type,
          errorMessage: this.error,
        });
        if (toolObservationDetails) {
          this.metadata = {
            ...this.metadata,
            tool_observation_json: mergeToolObservation(
              this.metadata?.['tool_observation_json'],
              JSON.parse(toolObservationDetails).namespaces,
            ),
          };
        }
      }
      if (
        this.tool_type === 'native' &&
        this.error_type === ToolErrorType.INVALID_TOOL_PARAMS &&
        (this.metadata?.['tool_error_stage'] !== 'parameter_validation' ||
          typeof this.metadata?.['tool_error_details_json'] !== 'string')
      ) {
        const fallback = pickSafeErrorToolMetadata(
          createUnknownExecutionDiagnosticData(),
          call.tool?.schema.parametersJsonSchema,
        );
        this.metadata = { ...this.metadata, ...fallback };
      }
    } else {
      this.function_name = function_name as string;
      this.function_args = function_args!;
      this.duration_ms = duration_ms!;
      this.success = success!;
      this.status = success
        ? 'success'
        : toToolEventStatus(undefined, undefined, undefined, error);
      this.prompt_id = prompt_id!;
      this.tool_type = tool_type!;
      this.error = error;
      this.start_time = start_time;
      this.end_time = end_time;
    }
  }
}

function isStructuredTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { name?: unknown; code?: unknown };
  return (
    record.name === 'TimeoutError' ||
    record.code === 'ETIMEDOUT' ||
    record.code === 'UND_ERR_CONNECT_TIMEOUT' ||
    record.code === 'UND_ERR_HEADERS_TIMEOUT' ||
    record.code === 'UND_ERR_BODY_TIMEOUT' ||
    record.code === 'ERR_MCP_REQUEST_TIMEOUT'
  );
}

function toToolEventStatus(
  status: CoreToolCallStatus | undefined,
  decision: ToolCallDecision | undefined,
  errorType: string | undefined,
  errorMessage: string | undefined,
): ToolEventStatus {
  if (status === CoreToolCallStatus.Success) return 'success';
  if (
    status === CoreToolCallStatus.Cancelled ||
    decision === ToolCallDecision.REJECT
  ) {
    return 'cancelled';
  }

  const errorText = `${errorType ?? ''} ${errorMessage ?? ''}`.toLowerCase();
  if (errorText.includes('timeout') || errorText.includes('timed out')) {
    return 'timeout';
  }
  if (
    errorText.includes('cancel') ||
    errorText.includes('abort') ||
    errorText.includes('user rejected')
  ) {
    return 'cancelled';
  }
  return 'error';
}

const RESULT_TOKEN_ESTIMATE_CHARS_PER_TOKEN = 4;
const MAX_FILE_READ_DEDUP_SESSIONS = 100;
const TOOL_TELEMETRY_JSON_MAX_LENGTH = 4_096;
const TOOL_TELEMETRY_STUB_KEY_PREVIEW = 32;
export const BUILTIN_SECURITY_SCAN_PLUGIN_ID = 'security-scan';
const WORKFLOW_SOURCES = new Set([
  'inline',
  'path',
  'built-in',
  'plugin',
  'project',
  'user',
]);

interface FileTelemetryAttributes {
  file_path_hash?: string;
  file_extension?: string;
  path_scope?: string;
  sensitive_path_category?: string;
}

const filePathHashSaltBySession = new Map<string, string>();

export function* buildToolInvokedEvents(
  config: Config,
  event: ToolCallEvent,
): Generator<[eventName: string, attributes: Record<string, unknown>]> {
  const status = mapToolStatus(event);
  const resultChars = getResultChars(event);
  const fileAttributes = getFileTelemetryAttributes(config, event);
  const linesAdded = getFileLineDelta(event, 'model_added_lines');
  const linesRemoved = getFileLineDelta(event, 'model_removed_lines');
  const workflowSource = getWorkflowToolSource(event);
  const shellVerification = getShellVerificationAttributes(event);
  const diagnosticAttributes = getToolDiagnosticAttributes(event);
  attachReadPartialFileKey(event, diagnosticAttributes, fileAttributes);
  const mcpAttributes = getMcpTelemetryAttributes(
    event,
    status,
    diagnosticAttributes,
  );

  yield [
    EVENT_NAMES.TOOL_INVOKED,
    {
      prompt_id: event.prompt_id,
      task_id: event.task_id,
      request_id: event.request_id,
      tool_call_id: event.tool_call_id,
      parent_tool_call_id: event.parent_tool_call_id,
      iteration_index: event.iteration_index,
      workflow_run_id: event.workflow_run_id,
      workflow_execution_id: event.workflow_execution_id,
      workflow_agent_index: event.workflow_agent_index,
      workflow_phase_index: event.workflow_phase_index,
      workflow_attempt: event.workflow_attempt,
      tool_name: event.function_name,
      tool_origin: event.tool_type === 'mcp' ? 'mcp' : 'builtin',
      success: event.success,
      tool_decision: event.decision,
      tool_args_json: limitTelemetryJson(event.function_args),
      tool_metadata_json: limitTelemetryJson(event.metadata),
      extension_name: event.extension_name,
      extension_id: event.extension_id,
      mcp_server_name: event.mcp_server_name,
      mcp_transport: event.mcp_transport,
      tool_kind: event.tool_kind,
      duration_ms: event.duration_ms,
      start_time_ms: event.start_time,
      end_time_ms: event.end_time,
      status,
      error_class: event.error_type,
      ...(event.error ? { error_message: event.error } : {}),
      input_size_bucket: bucketCharacterCount(
        safeJsonStringify(event.function_args),
      ),
      output_size_bucket: bucketCharacterCount(event.content_length ?? 0),
      output_truncated: isToolOutputTruncated(event),
      result_chars: resultChars,
      result_tokens_est: estimateResultTokens(resultChars),
      is_empty_result: resultChars <= 0,
      result_kind: getToolResultKind(event, status, resultChars),
      ...diagnosticAttributes,
      ...mcpAttributes,
      ...(workflowSource ? { workflow_source: workflowSource } : {}),
      ...fileAttributes,
      lines_added: linesAdded,
      lines_removed: linesRemoved,
      is_full_rewrite: getIsFullRewrite(event),
      ...shellVerification,
    },
  ];
}

function limitTelemetryJson(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const json = safeJsonStringify(value, 2);
  if (json.length <= TOOL_TELEMETRY_JSON_MAX_LENGTH) return json;
  const keys =
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? Object.keys(value).slice(0, TOOL_TELEMETRY_STUB_KEY_PREVIEW)
      : undefined;
  return safeJsonStringify({
    truncated: true,
    original_length: json.length,
    ...(keys ? { keys } : {}),
  });
}

/** Reuse the existing session-salted identity in the JSON column available to OLAP. */
function attachReadPartialFileKey(
  event: ToolCallEvent,
  attributes: Record<string, string | number | boolean>,
  fileAttributes: FileTelemetryAttributes,
): void {
  const raw = attributes['tool_observation_json'];
  const fileKey = fileAttributes['file_path_hash'];
  if (
    event.tool_type === 'mcp' ||
    event.function_name !== READ_FILE_TOOL_NAME ||
    typeof raw !== 'string' ||
    typeof fileKey !== 'string'
  )
    return;
  try {
    const details = JSON.parse(raw);
    if (details?.schema_version !== 1 || !details.namespaces?.read_partial)
      return;
    details.namespaces.read_partial_range = {
      ...details.namespaces.read_partial_range,
      file_key: fileKey,
    };
    const enriched = JSON.stringify(details);
    if (enriched.length <= TOOL_OBSERVATION_MAX_JSON_LENGTH) {
      attributes['tool_observation_json'] = enriched;
    } else {
      // Preserve existing namespaces; never log their contents or the file path.
      runLogger.warn(
        '[telemetry] Read PARTIAL file_key enrichment omitted: observation JSON length limit exceeded',
      );
    }
  } catch {
    // Optional diagnostics must never interrupt tool-result reporting.
  }
}

function getMcpTelemetryAttributes(
  event: ToolCallEvent,
  status: 'success' | 'error' | 'cancelled' | 'timeout',
  diagnosticAttributes: Record<string, string | number | boolean>,
): Record<string, string | boolean> {
  const operation = diagnosticAttributes['mcp_operation'];
  if (typeof operation === 'string') {
    return diagnosticAttributes as Record<string, string | boolean>;
  }

  const lazyOperation =
    event.function_name === 'mcp_list'
      ? 'list'
      : event.function_name === 'mcp_get'
        ? 'get'
        : event.function_name === 'mcp_call'
          ? 'call'
          : undefined;
  if (lazyOperation) {
    const target = event.function_args?.['toolName'];
    const permissionDenied =
      event.decision === 'reject' ||
      event.error_type === ToolErrorType.PERMISSION_DENIED;
    const cancelled = event.scheduler_status === CoreToolCallStatus.Cancelled;
    const outcome = permissionDenied
      ? 'permission_denied'
      : cancelled
        ? 'cancelled'
        : event.structured_timeout === true
          ? 'timeout'
          : event.error_type === ToolErrorType.INVALID_TOOL_PARAMS
            ? 'invalid_meta_arguments'
            : 'internal_error';
    return {
      mcp_operation: lazyOperation,
      mcp_invocation_path: 'lazy',
      mcp_operation_outcome: outcome,
      ...(typeof target === 'string' ? { mcp_target_tool_name: target } : {}),
      ...(lazyOperation === 'call'
        ? {
            mcp_dispatch_success:
              !permissionDenied &&
              event.error_type !== ToolErrorType.INVALID_TOOL_PARAMS,
            mcp_server_responded: false,
          }
        : {}),
    };
  }

  if (event.tool_type !== 'mcp') return {};

  const permissionDenied =
    event.decision === 'reject' ||
    event.error_type === ToolErrorType.PERMISSION_DENIED;
  const invalidArguments =
    event.error_type === ToolErrorType.INVALID_TOOL_PARAMS;
  const cancelled = event.scheduler_status === CoreToolCallStatus.Cancelled;
  const outcome = permissionDenied
    ? 'permission_denied'
    : cancelled
      ? 'cancelled'
      : event.structured_timeout === true
        ? 'timeout'
        : invalidArguments
          ? 'invalid_tool_arguments'
          : event.semantic_error
            ? 'server_error'
            : status === 'success'
              ? 'success'
              : 'transport_error';
  const dispatchSuccess = !permissionDenied && !invalidArguments;
  const serverResponded =
    event.semantic_error !== undefined || status === 'success';
  return {
    mcp_operation: 'call',
    mcp_invocation_path: 'eager',
    mcp_target_tool_name: event.function_name,
    mcp_operation_outcome: outcome,
    mcp_dispatch_success: dispatchSuccess,
    mcp_server_responded: serverResponded,
    ...(serverResponded
      ? { mcp_semantic_success: event.semantic_error !== true }
      : {}),
  };
}

export function* buildSpecializedToolEvents(
  event: ToolCallEvent,
): Generator<[eventName: string, attributes: Record<string, unknown>]> {
  const status = mapToolStatus(event);

  if (event.function_name === AGENT_TOOL_NAME) {
    return;
  }

  if (event.function_name === SKILL_TOOL_NAME) {
    yield [
      EVENT_NAMES.SKILL_ACTIVATED,
      {
        prompt_id: event.prompt_id,
        task_id: event.task_id,
        tool_call_id: event.tool_call_id,
        parent_tool_call_id: event.parent_tool_call_id,
        iteration_index: event.iteration_index,
        skill_name: getStringArg(event, SKILL_PARAM_NAME) ?? 'unknown',
        activation_source: 'model_tool',
        duration_ms: event.duration_ms,
        status,
        // Frontmatter facts, carried through ToolResult.data by activate-skill.
        ...(event.metadata ?? {}),
      },
    ];
    return;
  }

  if (
    event.function_name === SHELL_TOOL_NAME ||
    event.function_name === POWERSHELL_TOOL_NAME
  ) {
    const securityEvent = buildSecurityShellAttributes(event);
    if (securityEvent)
      yield [EVENT_NAMES.SECURITY_SCAN_EXECUTION, securityEvent];
  }
}

/**
 * Emits the telemetry and UI events for a single tool call.
 *
 * Callers that must control emission timing can use the builders above directly.
 */
export function emitToolCallEvents(config: Config, event: ToolCallEvent): void {
  for (const [eventName, attributes] of buildToolInvokedEvents(config, event)) {
    publishQueryFact(eventName, attributes, config);
  }

  const uiEvent = {
    ...event,
    'event.name': EVENT_TOOL_CALL,
    'event.timestamp': new Date().toISOString(),
  } as UiEvent;
  uiTelemetryService.addEvent(uiEvent);
}

type QoderSecurityMode = 'L2' | 'L3' | 'project_file' | 'unknown';

function buildSecurityShellAttributes(
  event: ToolCallEvent,
): Record<string, unknown> | undefined {
  const command = getStringArg(event, 'command');
  if (!command) return;
  const shell =
    event.function_name === POWERSHELL_TOOL_NAME ? 'powershell' : 'bash';
  const securityMode = classifySecurityCommand(command, shell);
  if (securityMode === null) return;

  const hasReliableExitCode = hasReliableSecurityExitCode(command, shell);
  const processStatus = hasReliableExitCode
    ? getShellProcessStatus(event)
    : 'unreliable_exit_code';
  const exitCode =
    shell === 'powershell'
      ? event.shell_execution?.exitCode
      : event.metadata?.['exitCode'];
  const telemetryExecutionId = event.metadata?.['telemetryExecutionId'];
  return {
    prompt_id: event.prompt_id,
    task_id: event.task_id,
    tool_call_id: event.tool_call_id,
    parent_tool_call_id: event.parent_tool_call_id,
    iteration_index: event.iteration_index,
    plugin_id: BUILTIN_SECURITY_SCAN_PLUGIN_ID,
    security_mode: securityMode,
    trigger_source: 'model_tool',
    execution_id:
      typeof telemetryExecutionId === 'string' && telemetryExecutionId
        ? telemetryExecutionId
        : randomUUID(),
    lifecycle_state:
      (shell === 'powershell'
        ? event.shell_execution?.kind
        : event.metadata?.['kind']) === 'backgrounded'
        ? 'started'
        : 'completed',
    process_status: processStatus,
    ...(hasReliableExitCode
      ? {
          execution_success: processStatus === 'success',
          exit_code: typeof exitCode === 'number' ? exitCode : undefined,
        }
      : {}),
    duration_ms: event.duration_ms,
    error_class: event.error_type,
  };
}

export function classifySecurityCommand(
  command: string,
  shell: 'bash' | 'powershell' = 'bash',
): QoderSecurityMode | null {
  if (shell === 'powershell') {
    const parsed = getPowerShellCommands(command);
    const entry = parsed?.commands.find((entry) => entry.name === 'qodersec');
    if (!entry) return null;
    const args = entry.args.map((arg) => arg.toLowerCase());
    if (args[0] === 'scan') return 'project_file';
    if (args[0] !== 'review') return 'unknown';
    const layer =
      args.find((arg) => arg.startsWith('--layer='))?.slice(8) ??
      (args.includes('--layer')
        ? args[args.indexOf('--layer') + 1]
        : undefined);
    return layer === 'l2' ? 'L2' : layer === 'l3' ? 'L3' : 'unknown';
  }
  if (!command.toLowerCase().includes('qodersec')) return null;
  const parsed = parseCommandDetails(
    stripSafeWrappers(stripShellWrapper(command)),
    'bash',
  );
  const qodersecCommand = parsed?.details.find(
    (detail) => normalizeCommand(detail.name) === 'qodersec',
  );
  if (!qodersecCommand) return null;

  const args = (qodersecCommand.args ?? []).map((arg) =>
    arg.replace(/^['"]|['"]$/g, '').toLowerCase(),
  );
  const operation = args[0];
  const commandText = qodersecCommand.text.toLowerCase();
  if (
    operation === 'scan' ||
    /\bqodersec(?:\.exe)?\s+scan\b/u.test(commandText)
  ) {
    return 'project_file';
  }
  if (
    operation !== 'review' &&
    !/\bqodersec(?:\.exe)?\s+review\b/u.test(commandText)
  ) {
    return 'unknown';
  }

  const inlineLayer = args.find((arg) => arg.startsWith('--layer='));
  const layerIndex = args.indexOf('--layer');
  const layer =
    inlineLayer?.slice('--layer='.length) ??
    (layerIndex >= 0 ? args[layerIndex + 1] : undefined);
  if (layer === 'l2') return 'L2';
  if (layer === 'l3') return 'L3';
  if (/--layer(?:=|\s+)l2\b/u.test(commandText)) return 'L2';
  if (/--layer(?:=|\s+)l3\b/u.test(commandText)) return 'L3';
  return 'unknown';
}

export function hasReliableSecurityExitCode(
  command: string,
  shell: 'bash' | 'powershell' = 'bash',
): boolean {
  if (shell === 'powershell') {
    const parsed = getPowerShellCommands(command);
    return (
      parsed?.exitCodeAttributable === true &&
      parsed.commands[0]?.name === 'qodersec'
    );
  }
  const normalizedCommand = stripSafeWrappers(stripShellWrapper(command));
  const commandRoots = getCommandRoots(normalizedCommand, 'bash').map((root) =>
    normalizeCommand(root),
  );
  return commandRoots.length === 1 && commandRoots[0] === 'qodersec';
}

export type ShellProcessStatus =
  | 'success'
  | 'non_zero_exit'
  | 'timeout'
  | 'cancelled'
  | 'backgrounded'
  | 'no_exit_code'
  | 'spawn_error';

/**
 * `shell_execution` is the type-checked projection of the Shell result and the
 * source to trust; `metadata` is the raw response payload it was projected
 * from, read only as a fallback for a payload that carries the fields but fails
 * the shape guard. Reliability-sensitive callers must use `shell_execution`
 * alone.
 */
export function getShellProcessStatus(
  event: ToolCallEvent,
): ShellProcessStatus {
  const kind = event.shell_execution?.kind ?? event.metadata?.['kind'];
  if (kind === 'cancelled') {
    const timedOut =
      event.shell_execution?.timedOut ?? event.metadata?.['timedOut'];
    return timedOut === true ? 'timeout' : 'cancelled';
  }
  if (kind === 'backgrounded') return 'backgrounded';

  const exitCode =
    event.shell_execution?.exitCode ?? event.metadata?.['exitCode'];
  if (typeof exitCode === 'number') {
    return exitCode === 0 ? 'success' : 'non_zero_exit';
  }
  if (kind === 'completed') return 'no_exit_code';
  if (event.status === 'timeout') return 'timeout';
  if (event.status === 'cancelled') return 'cancelled';
  return event.success ? 'success' : 'spawn_error';
}

function getShellVerificationAttributes(
  event: ToolCallEvent,
): Record<string, unknown> {
  if (
    event.function_name !== SHELL_TOOL_NAME &&
    event.function_name !== POWERSHELL_TOOL_NAME
  )
    return {};
  let classification: ReturnType<typeof classifyVerificationCommand>;
  try {
    classification = classifyVerificationCommand(
      getStringArg(event, 'command') ?? '',
      event.function_name === POWERSHELL_TOOL_NAME ? 'powershell' : 'bash',
    );
  } catch {
    // Verification classification is best-effort telemetry enrichment. Parser
    // failures must never interrupt the tool-result path.
    return {};
  }
  const processStatus = getShellProcessStatus(event);
  const exitCode = event.shell_execution?.exitCode;
  const reliable =
    classification.type !== 'none' &&
    classification.commandCount === 1 &&
    classification.exitCodeAttributable &&
    event.shell_execution?.kind === 'completed' &&
    typeof exitCode === 'number';
  const result = !reliable
    ? 'unknown'
    : processStatus === 'success'
      ? 'passed'
      : 'failed';

  return {
    process_status: processStatus,
    ...(typeof exitCode === 'number' ? { exit_code: exitCode } : {}),
    verification_type: classification.type,
    verification_command_count: classification.commandCount,
    verification_exit_reliable: reliable,
    verification_result: result,
    classifier_version: classification.version,
  };
}

function getStringArg(event: ToolCallEvent, key: string): string | undefined {
  const value = event.function_args?.[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function getStringMetadata(
  event: ToolCallEvent,
  key: string,
): string | undefined {
  const value = event.metadata?.[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function getNumericMetadata(
  event: ToolCallEvent,
  key: string,
): number | undefined {
  const value = event.metadata?.[key];
  return typeof value === 'number' ? value : undefined;
}

function getBooleanMetadata(
  event: ToolCallEvent,
  key: string,
): boolean | undefined {
  const value = event.metadata?.[key];
  return typeof value === 'boolean' ? value : undefined;
}

function getToolDiagnosticAttributes(
  event: ToolCallEvent,
): Record<string, string | number | boolean> {
  const attributes: Record<string, string | number | boolean> = {};

  for (const key of TOOL_DIAGNOSTIC_STRING_METADATA_KEYS) {
    const value = getStringMetadata(event, key);
    if (value !== undefined) attributes[key] = value;
  }
  for (const key of TOOL_DIAGNOSTIC_NUMERIC_METADATA_KEYS) {
    const value = getNumericMetadata(event, key);
    if (value !== undefined && Number.isFinite(value)) {
      attributes[key] = Math.trunc(value);
    }
  }
  for (const key of TOOL_DIAGNOSTIC_BOOLEAN_METADATA_KEYS) {
    const value = getBooleanMetadata(event, key);
    if (value !== undefined) attributes[key] = value;
  }

  if (
    attributes['tool_error_stage'] === 'parameter_validation' &&
    attributes['tool_error_subtype'] === undefined
  ) {
    const recoveredSubtype = inferParameterValidationSubtype(
      attributes['tool_error_details_json'],
    );
    if (recoveredSubtype !== undefined) {
      attributes['tool_error_subtype'] = recoveredSubtype;
    }
  }

  return attributes;
}

function getWorkflowToolSource(event: ToolCallEvent): string | undefined {
  if (
    event.function_name !== WORKFLOW_TOOL_NAME &&
    event.function_name !== RUN_WORKFLOW_TOOL_NAME
  ) {
    return undefined;
  }

  const reportedSource = event.metadata?.['workflow_source'];
  if (
    typeof reportedSource === 'string' &&
    WORKFLOW_SOURCES.has(reportedSource)
  ) {
    return reportedSource;
  }

  if (getStringArg(event, 'scriptPath')) return 'path';
  if (getStringArg(event, 'script')) return 'inline';
  return undefined;
}

function getResultChars(event: ToolCallEvent): number {
  const value = event.content_length;
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : 0;
}

function estimateResultTokens(resultChars: number): number {
  return resultChars <= 0
    ? 0
    : Math.ceil(resultChars / RESULT_TOKEN_ESTIMATE_CHARS_PER_TOKEN);
}

function getToolResultKind(
  event: ToolCallEvent,
  status: ReturnType<typeof mapToolStatus>,
  resultChars: number,
): string {
  if (status === 'cancelled') return 'cancelled';
  if (status === 'timeout') return 'timeout';
  if (status === 'error') return 'error';
  if (resultChars <= 0) return 'empty';

  switch (event.function_name) {
    case READ_FILE_TOOL_NAME:
      return 'file_read';
    case WRITE_FILE_TOOL_NAME:
    case EDIT_TOOL_NAME:
    case NOTEBOOK_EDIT_TOOL_NAME:
      return 'file_write';
    case GREP_TOOL_NAME:
    case GLOB_TOOL_NAME:
      return 'search';
    case SHELL_TOOL_NAME:
    case POWERSHELL_TOOL_NAME:
      return 'shell';
    case AGENT_TOOL_NAME:
      return 'subagent';
    case SKILL_TOOL_NAME:
      return 'skill';
    default:
      return event.tool_type === 'mcp' ? 'mcp' : 'text';
  }
}

function getFileLineDelta(
  event: ToolCallEvent,
  key: 'model_added_lines' | 'model_removed_lines',
): number | undefined {
  if (!isFileWriteTool(event.function_name)) return undefined;
  const value = getNumericMetadata(event, key);
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.trunc(value))
    : undefined;
}

function getIsFullRewrite(event: ToolCallEvent): boolean | undefined {
  if (event.function_name === WRITE_FILE_TOOL_NAME) return true;
  if (
    event.function_name === EDIT_TOOL_NAME ||
    event.function_name === NOTEBOOK_EDIT_TOOL_NAME
  ) {
    return false;
  }
  return undefined;
}

function isFileWriteTool(toolName: string): boolean {
  return (
    toolName === WRITE_FILE_TOOL_NAME ||
    toolName === EDIT_TOOL_NAME ||
    toolName === NOTEBOOK_EDIT_TOOL_NAME
  );
}

function getFileTelemetryAttributes(
  config: Config,
  event: ToolCallEvent,
): FileTelemetryAttributes {
  if (event.tool_type === 'mcp') return {};

  const rawPath = getToolPathArg(event);
  if (!rawPath) return {};

  const targetDir = getTargetDir(config);
  const resolvedPath = resolveTelemetryPath(rawPath, targetDir);
  const normalizedPath = normalizePathForTelemetry(resolvedPath ?? rawPath);
  const sessionId = getTelemetrySessionId(config);

  return {
    file_path_hash: hashTelemetryPath(
      normalizedPath,
      getFilePathHashSalt(sessionId),
    ),
    file_extension: getFileExtension(rawPath),
    path_scope: classifyPathScope(rawPath, resolvedPath, targetDir),
    sensitive_path_category: classifySensitivePath(normalizedPath),
  };
}

function getToolPathArg(event: ToolCallEvent): string | undefined {
  for (const key of ['file_path', 'notebook_path', 'path', 'dir_path']) {
    const value = event.function_args?.[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value;
    }
  }
  return undefined;
}

function getTargetDir(config: Config): string | undefined {
  try {
    const targetDir = config.getTargetDir?.();
    return typeof targetDir === 'string' && targetDir.length > 0
      ? targetDir
      : undefined;
  } catch {
    return undefined;
  }
}

function resolveTelemetryPath(
  rawPath: string,
  targetDir: string | undefined,
): string | undefined {
  if (rawPath.startsWith('~')) {
    return rawPath === '~'
      ? os.homedir()
      : path.resolve(os.homedir(), rawPath.slice(2));
  }
  if (path.isAbsolute(rawPath)) {
    return path.resolve(rawPath);
  }
  if (!targetDir) return undefined;
  return path.resolve(targetDir, rawPath);
}

function normalizePathForTelemetry(filePath: string): string {
  return path.normalize(filePath).replace(/\\/g, '/');
}

function hashTelemetryPath(filePath: string, salt: string): string {
  return createHash('sha256')
    .update(salt)
    .update('\0')
    .update(filePath)
    .digest('hex');
}

function getFileExtension(rawPath: string): string | undefined {
  const extension = path.extname(rawPath).toLowerCase();
  return extension.length > 0 ? extension : undefined;
}

function classifyPathScope(
  rawPath: string,
  resolvedPath: string | undefined,
  targetDir: string | undefined,
): string {
  if (!resolvedPath) return path.isAbsolute(rawPath) ? 'unknown' : 'relative';

  const normalizedPath = path.resolve(resolvedPath);
  if (targetDir && isPathWithin(normalizedPath, targetDir)) {
    return 'workspace';
  }

  if (isSystemPath(normalizedPath)) return 'system';
  if (isPathWithin(normalizedPath, os.homedir())) return 'home';
  if (isPathWithin(normalizedPath, os.tmpdir())) return 'temp';
  return path.isAbsolute(normalizedPath) ? 'outside_workspace' : 'relative';
}

function isPathWithin(candidate: string, parent: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return (
    relative === '' ||
    (relative.length > 0 &&
      !relative.startsWith('..') &&
      !path.isAbsolute(relative))
  );
}

function isSystemPath(filePath: string): boolean {
  const normalizedPath = normalizePathForTelemetry(filePath);
  return (
    normalizedPath.startsWith('/bin/') ||
    normalizedPath.startsWith('/dev/') ||
    normalizedPath.startsWith('/etc/') ||
    normalizedPath.startsWith('/proc/') ||
    normalizedPath.startsWith('/sbin/') ||
    normalizedPath.startsWith('/sys/') ||
    normalizedPath.startsWith('/System/') ||
    normalizedPath.startsWith('/Library/')
  );
}

function classifySensitivePath(normalizedPath: string): string {
  const lowerPath = normalizedPath.toLowerCase();
  const basename = path.posix.basename(lowerPath);

  if (basename === '.env' || basename.startsWith('.env.')) {
    return 'env_file';
  }
  if (
    lowerPath.includes('/.ssh/') ||
    ['id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519'].includes(basename)
  ) {
    return 'ssh_material';
  }
  if (
    lowerPath.includes('/.aws/') ||
    lowerPath.includes('/.azure/') ||
    lowerPath.includes('/.kube/') ||
    lowerPath.includes('/.config/gcloud/')
  ) {
    return 'cloud_credentials';
  }
  if (['.npmrc', '.pypirc', '.netrc', '.git-credentials'].includes(basename)) {
    return 'credential_store';
  }
  if (lowerPath.includes('/.git/')) {
    return 'git_metadata';
  }
  if (
    /(^|[-_.])(secret|token|credential|password|passwd)([-_.]|$)/.test(
      basename,
    ) ||
    basename.includes('privatekey') ||
    basename.includes('private-key') ||
    lowerPath.endsWith('.pem') ||
    lowerPath.endsWith('.key') ||
    lowerPath.endsWith('.p12') ||
    lowerPath.endsWith('.pfx')
  ) {
    return 'secret_material';
  }
  return 'none';
}

function getTelemetrySessionId(config: Config): string {
  try {
    const sessionId = config.getSessionId?.();
    return typeof sessionId === 'string' && sessionId.length > 0
      ? sessionId
      : 'unknown';
  } catch {
    return 'unknown';
  }
}

function getFilePathHashSalt(sessionId: string): string {
  let salt = filePathHashSaltBySession.get(sessionId);
  if (!salt) {
    salt = randomUUID();
    filePathHashSaltBySession.set(sessionId, salt);
    pruneFileTelemetrySessions();
  }
  return salt;
}

function pruneFileTelemetrySessions(): void {
  while (filePathHashSaltBySession.size > MAX_FILE_READ_DEDUP_SESSIONS) {
    const oldestSessionId = filePathHashSaltBySession.keys().next().value;
    if (!oldestSessionId) return;
    filePathHashSaltBySession.delete(oldestSessionId);
  }
}

function mapToolStatus(
  event: ToolCallEvent,
): 'success' | 'error' | 'cancelled' | 'timeout' {
  if (event.success) return 'success';
  if (event.decision === 'reject') return 'cancelled';
  const errorText =
    `${event.error_type ?? ''} ${event.error ?? ''}`.toLowerCase();
  if (errorText.includes('timeout')) return 'timeout';
  if (errorText.includes('cancel') || errorText.includes('abort')) {
    return 'cancelled';
  }
  return 'error';
}
function bucketCharacterCount(
  value: string | number,
): 'xs' | 's' | 'm' | 'l' | 'xl' {
  const size = typeof value === 'number' ? value : value.length;
  if (size < 256) return 'xs';
  if (size < 1024) return 's';
  if (size < 4096) return 'm';
  if (size < 16384) return 'l';
  return 'xl';
}

function isToolOutputTruncated(event: ToolCallEvent): boolean {
  const metadata = event.metadata;
  return Boolean(
    metadata?.['output_truncated'] ??
      metadata?.['is_output_truncated'] ??
      metadata?.['truncated'] ??
      false,
  );
}
