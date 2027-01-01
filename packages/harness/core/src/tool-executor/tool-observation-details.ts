/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  DEFAULT_GLOB_RESULT_LIMIT,
  DEFAULT_GREP_HEAD_LIMIT,
} from '../tools/search-result-limits.js';
import { getPlatform } from '../utils/platform.js';
import { bashRiskObservation, outputObservation } from './tool-observation-runtime.js';
import { SHELL_PERSISTED_OUTPUT_MAX_BYTES } from '../utils/shellOutputPolicy.js';

type ObservationRecord = Record<string, unknown>;
type ObservationNamespaces = Record<string, ObservationRecord>;

const TOOL_OBSERVATION_SCHEMA_VERSION = 1;
export const TOOL_OBSERVATION_MAX_JSON_LENGTH = 4_096;
const TOOL_OBSERVATION_MAX_NAMESPACES = 8;
const TOOL_OBSERVATION_MAX_FIELDS_PER_NAMESPACE = 16;
const TOOL_OBSERVATION_MAX_STRING_LENGTH = 64;

export interface ToolObservationDetailsInput {
  toolName: string;
  args: unknown;
  result?: unknown;
  errorType?: string;
  errorMessage?: string;
  webRawResultCount?: number;
  webKeptResultCount?: number;
}

function record(value: unknown): ObservationRecord | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as ObservationRecord)
    : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function bucket(
  value: number | undefined,
  boundaries: ReadonlyArray<[number, string]>,
  overflow: string,
): string | undefined {
  if (value === undefined) return undefined;
  for (const [upper, label] of boundaries) {
    if (value <= upper) return label;
  }
  return overflow;
}

const lineBucket = (value: number | undefined) => bucket(
  value,
  [[0, '0'], [10, '1_10'], [50, '11_50'], [100, '51_100'], [500, '101_500'], [1_000, '501_1000']],
  'over_1000',
);

const offsetBucket = (value: number | undefined) => bucket(
  value,
  [[0, '0'], [10, '1_10'], [100, '11_100'], [500, '101_500'], [1_000, '501_1000']],
  'over_1000',
);

const resultCountBucket = (value: number | undefined) => bucket(
  value,
  [[0, '0'], [5, '1_5'], [10, '6_10'], [50, '11_50'], [100, '51_100'], [200, '101_200'], [500, '201_500'], [1_000, '501_1000']],
  'over_1000',
);

// WebSearch 后端返回条数的细分桶:0–10 逐条精确(RESULT_LIMIT=10,上限内每条单独成桶,
// 这样「后端总返回 6 条还是 9 条」看得清),11–15 与 15+ 仍各为一个大桶。
// 与 Grep/Glob 共用的 resultCountBucket 分开,避免改动搜索工具的既有粗桶口径。
const webResultCountBucket = (value: number | undefined) => bucket(
  value,
  [
    [0, '0'], [1, '1'], [2, '2'], [3, '3'], [4, '4'], [5, '5'],
    [6, '6'], [7, '7'], [8, '8'], [9, '9'], [10, '10'], [15, '11_15'],
  ],
  'over_15',
);

const inputLengthBucket = (value: number | undefined) => bucket(
  value,
  [[0, '0'], [20, '1_20'], [40, '21_40'], [80, '41_80'], [100, '81_100'], [500, '101_500'], [1_000, '501_1000'], [2_000, '1001_2000']],
  'over_2000',
);

function readRangeMode(
  hasOffset: boolean,
  hasLimit: boolean,
): 'offset_limit' | 'offset_only' | 'limit_only' | 'unbounded' {
  if (hasOffset && hasLimit) return 'offset_limit';
  if (hasOffset) return 'offset_only';
  if (hasLimit) return 'limit_only';
  return 'unbounded';
}

function readLimitKind(
  isTooLarge: boolean,
  errorMessage: string | undefined,
): 'token' | 'size' | 'unknown' | undefined {
  if (!isTooLarge) return undefined;
  const normalizedMessage = errorMessage?.toLowerCase() ?? '';
  if (normalizedMessage.includes('token')) return 'token';
  if (
    normalizedMessage.includes('size') ||
    normalizedMessage.includes('byte')
  ) {
    return 'size';
  }
  return 'unknown';
}

function readOutcome(
  isTooLarge: boolean,
  rangeMode: ReturnType<typeof readRangeMode>,
  hasLineOutcomeEvidence: boolean,
  isPartialSuccess: boolean,
): 'direct_too_large' | 'partial_too_large' | 'partial_success' | 'full_success' | undefined {
  if (isTooLarge) {
    return rangeMode === 'unbounded'
      ? 'direct_too_large'
      : 'partial_too_large';
  }
  if (!hasLineOutcomeEvidence) return undefined;
  return isPartialSuccess ? 'partial_success' : 'full_success';
}

function readPartialTrigger(
  isPartialSuccess: boolean,
  rangeMode: ReturnType<typeof readRangeMode>,
): 'automatic_unknown' | 'explicit_range' | undefined {
  if (!isPartialSuccess) return undefined;
  return rangeMode === 'unbounded' ? 'automatic_unknown' : 'explicit_range';
}

function compact(value: ObservationRecord): ObservationRecord {
  return Object.fromEntries(
    Object.entries(value).filter(([, item]) => item !== undefined),
  );
}

function readDetails(input: ToolObservationDetailsInput): ObservationRecord {
  const args = record(input.args) ?? {};
  const offset = finiteNumber(args['offset']);
  const limit = finiteNumber(args['limit']);
  const result = record(input.result);
  const file = record(result?.['file']);
  const numLines = finiteNumber(file?.['numLines']);
  const startLine = finiteNumber(file?.['startLine']);
  const totalLines = finiteNumber(file?.['totalLines']);
  const hasOffset = offset !== undefined;
  const hasLimit = limit !== undefined;
  const rangeMode = readRangeMode(hasOffset, hasLimit);
  const isPartialSuccess = numLines !== undefined && totalLines !== undefined && (
    (startLine ?? 1) > 1 || numLines < totalLines
  );
  const hasLineOutcomeEvidence = numLines !== undefined && totalLines !== undefined;
  const isTooLarge = input.errorType?.toLowerCase() === 'file_too_large';
  const limitKind = readLimitKind(isTooLarge, input.errorMessage);

  return compact({
    range_mode: rangeMode,
    offset_bucket: offsetBucket(offset),
    limit_bucket: lineBucket(limit),
    partial_outcome: readOutcome(
      isTooLarge,
      rangeMode,
      hasLineOutcomeEvidence,
      isPartialSuccess,
    ),
    partial_trigger: readPartialTrigger(isPartialSuccess, rangeMode),
    limit_kind: limitKind,
    returned_lines_bucket: lineBucket(numLines),
  });
}

function searchDetails(input: ToolObservationDetailsInput, isGlob: boolean): ObservationRecord {
  const args = record(input.args) ?? {};
  const result = record(input.result);
  const mode = result?.['mode'];
  let rawResultCount: unknown;
  if (isGlob) {
    rawResultCount = result?.['totalMatches'] ?? result?.['numFiles'];
  } else if (mode === 'content') {
    rawResultCount =
      result?.['numMatches'] ?? result?.['numLines'] ?? result?.['numFiles'];
  } else {
    rawResultCount = result?.['numMatches'] ?? result?.['numFiles'];
  }
  const resultCount = finiteNumber(rawResultCount);
  const explicitLimit = finiteNumber(args['head_limit'] ?? args['limit']);
  const appliedLimit = finiteNumber(result?.['appliedLimit']);
  const defaultLimit = isGlob
    ? DEFAULT_GLOB_RESULT_LIMIT
    : DEFAULT_GREP_HEAD_LIMIT;
  const totalFiles = finiteNumber(result?.['totalFiles']);
  const numFiles = finiteNumber(result?.['numFiles']);
  const totalLines = finiteNumber(result?.['totalLines']);
  const numLines = finiteNumber(result?.['numLines']);
  const reportedTruncated = typeof result?.['truncated'] === 'boolean'
    ? result['truncated']
    : undefined;
  let inferredTruncated: boolean | undefined;
  if (mode === 'content' && totalLines !== undefined && numLines !== undefined) {
    inferredTruncated = totalLines > numLines;
  } else if (totalFiles !== undefined && numFiles !== undefined) {
    inferredTruncated = totalFiles > numFiles;
  }
  const countComplete = typeof result?.['countIsComplete'] === 'boolean'
    ? result['countIsComplete']
    : undefined;

  return compact({
    result_count_bucket: resultCountBucket(resultCount),
    limit_bucket: resultCountBucket(explicitLimit ?? appliedLimit ?? defaultLimit),
    limit_source: explicitLimit !== undefined ? 'explicit' : 'default',
    truncated: reportedTruncated ?? inferredTruncated,
    count_complete: countComplete,
  });
}

function webDetails(input: ToolObservationDetailsInput, isSearch: boolean): ObservationRecord {
  const args = record(input.args) ?? {};
  const rawInput = isSearch ? args['query'] : args['url'];
  const result = record(input.result);
  const results = Array.isArray(result?.['results']) ? result?.['results'] : undefined;
  const rawCount = finiteNumber(input.webRawResultCount);
  const keptCount = finiteNumber(input.webKeptResultCount) ?? results?.length;
  return compact({
    input_length_bucket: inputLengthBucket(typeof rawInput === 'string' ? rawInput.length : undefined),
    result_count_raw_bucket: isSearch ? webResultCountBucket(rawCount) : undefined,
    result_count_kept_bucket: isSearch ? webResultCountBucket(keptCount) : undefined,
    // 精确原始返回条数:供服务端 MAX() 求「最大后端返回数量」,并校验细分桶边界。
    // 只是结果条数(非内容),不涉隐私;历史版本无此字段,服务端按粗桶降级。
    raw_count: isSearch ? rawCount : undefined,
    truncated: isSearch && rawCount !== undefined && keptCount !== undefined
      ? rawCount > keptCount
      : undefined,
  });
}

function serializeObservationNamespaces(
  namespaces: ObservationNamespaces,
): string | undefined {
  const populatedNamespaces = Object.fromEntries(
    Object.entries(namespaces)
      .slice(0, TOOL_OBSERVATION_MAX_NAMESPACES)
      .map(([namespace, details]) => [
        namespace,
        Object.fromEntries(
          Object.entries(details)
            .slice(0, TOOL_OBSERVATION_MAX_FIELDS_PER_NAMESPACE)
            .filter(([, value]) =>
              typeof value === 'boolean' ||
              (typeof value === 'number' && Number.isFinite(value)) ||
              (typeof value === 'string' && value.length <= TOOL_OBSERVATION_MAX_STRING_LENGTH),
            ),
        ),
      ])
      .filter(([, details]) => Object.keys(details).length > 0),
  );
  if (Object.keys(populatedNamespaces).length === 0) return undefined;

  const json = JSON.stringify({
    schema_version: TOOL_OBSERVATION_SCHEMA_VERSION,
    namespaces: populatedNamespaces,
  });
  return json.length <= TOOL_OBSERVATION_MAX_JSON_LENGTH ? json : undefined;
}

/**
 * Builds a privacy-preserving, versioned summary for tool-observation charts.
 * Raw arguments and outputs are only inspected locally and are never copied.
 */
export function buildToolObservationDetails(
  input: ToolObservationDetailsInput,
): string | undefined {
  const name = input.toolName.toLowerCase();

  if (name === 'edit') {
    const args = record(input.args);
    return serializeObservationNamespaces({ edit: compact({
      allow_multiple: args ? args['replace_all'] === true : undefined,
    }) });
  }

  if (name === 'read') {
    const details = readDetails(input);
    return serializeObservationNamespaces({
      read_range: compact({
        mode: details['range_mode'],
        offset_bucket: details['offset_bucket'],
        limit_bucket: details['limit_bucket'],
        outcome: details['partial_outcome'],
        trigger: details['partial_trigger'],
        limit_kind: details['limit_kind'],
        returned_lines_bucket: details['returned_lines_bucket'],
      }),
    });
  }

  if (name === 'grep' || name === 'glob') {
    const details = searchDetails(input, name === 'glob');
    const result = record(input.result) ?? {};
    const original = finiteNumber(name === 'glob' ? result['totalMatches'] : result['mode'] === 'content' ? result['totalLines'] : result['totalFiles']);
    const retained = finiteNumber(result['mode'] === 'content' ? result['numLines'] : result['numFiles']);
    const limit = finiteNumber(result['appliedLimit']) ?? (name === 'glob' ? DEFAULT_GLOB_RESULT_LIMIT : DEFAULT_GREP_HEAD_LIMIT);
    const countIsComplete = result['countIsComplete'];
    return serializeObservationNamespaces({
      ...(original !== undefined && retained !== undefined && { output: {
        ...outputObservation(original, retained, result['mode'] === 'content' ? 'lines' : 'items', limit, name === 'glob' ? 'glob_items' : 'grep_results'),
        ...(typeof countIsComplete === 'boolean' && { count_complete: countIsComplete }),
      } }),
      result_limit: compact({
        count_bucket: details['result_count_bucket'],
        limit_bucket: details['limit_bucket'],
        limit_source: details['limit_source'],
        truncated: details['truncated'],
        count_complete: details['count_complete'],
      }),
    });
  }

  if (name === 'webfetch' || name === 'websearch') {
    const details = webDetails(input, name === 'websearch');
    return serializeObservationNamespaces({
      web_input: compact({
        length_bucket: details['input_length_bucket'],
      }),
      web_results: compact({
        raw_count_bucket: details['result_count_raw_bucket'],
        kept_count_bucket: details['result_count_kept_bucket'],
        raw_count: details['raw_count'],
        truncated: details['truncated'],
      }),
    });
  }

  if (name === 'bash') {
    // Bash 工具的 shell 运行环境。Windows 上 findSuitableShell() 总是解析到 Git Bash
    // (Shell.ts:186-190,显式避开 WSL 的 System32\bash.exe),其余平台(含 wsl)用系统
    // bash/zsh,所以「是否 Git Bash 运行环境」精确等价于平台是否为 Windows。platform
    // 一并上报,便于服务端在「非 Git Bash」里再按 wsl / macos / linux 下钻。
    const platform = getPlatform();
    const persisted = record(record(input.result)?.['persistedOutput']);
    const original = finiteNumber(persisted?.['originalSizeBytes']);
    const retained = finiteNumber(persisted?.['savedSizeBytes']);
    return serializeObservationNamespaces({
      ...(original !== undefined && retained !== undefined && { output: outputObservation(original, retained, 'bytes', SHELL_PERSISTED_OUTPUT_MAX_BYTES, 'shell_persisted_bytes') }),
      bash_risk: bashRiskObservation(input.args, input.result),
      shell_env: compact({
        runtime: platform === 'windows' ? 'git_bash' : 'non_git_bash',
        platform,
      }),
    });
  }

  return undefined;
}
