/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { isDangerousShellCommand } from '../tools/shell-permissions/dangerousCommandDetection.js';
import { runLogger } from '../utils/runLogger.js';

export type ObservationFields = Record<
  string,
  string | number | boolean | undefined
>;
export type ObservationNamespaces = Record<string, ObservationFields>;

export function mergeToolObservation(
  existing: unknown,
  additions: ObservationNamespaces,
): string | undefined {
  let namespaces: ObservationNamespaces = {};
  if (typeof existing === 'string') {
    try {
      const parsed = JSON.parse(existing);
      if (
        parsed.schema_version === 1 &&
        parsed.namespaces &&
        typeof parsed.namespaces === 'object'
      )
        namespaces = parsed.namespaces;
    } catch {
      /* Optional telemetry must not affect execution. */
    }
  }
  const merged = { ...namespaces };
  for (const [name, fields] of Object.entries(additions)) {
    const safe = Object.fromEntries(
      Object.entries(fields).filter(
        ([, value]) =>
          typeof value === 'boolean' ||
          (typeof value === 'number' && Number.isFinite(value) && value >= 0) ||
          (typeof value === 'string' && value.length <= 64),
      ),
    );
    if (Object.keys(safe).length) merged[name] = { ...merged[name], ...safe };
  }
  const json = JSON.stringify({ schema_version: 1, namespaces: merged });
  if (json.length <= 4096) return json;
  runLogger.warn(
    '[telemetry] Tool observation enrichment omitted: JSON length limit exceeded',
  );
  return typeof existing === 'string' ? existing : undefined;
}

export function outputObservation(
  original: number,
  retained: number,
  unit: string,
  limit: number,
  mechanism: string,
): ObservationFields {
  return {
    original_length: original,
    retained_length: retained,
    unit,
    limit,
    truncated: retained < original,
    mechanism,
  };
}

export function bashRiskObservation(
  args: unknown,
  result: unknown,
): ObservationFields {
  if (!args || typeof args !== 'object') return {};
  const input = args as Record<string, unknown>;
  const command = input['command'];
  if (typeof command !== 'string') return {};
  const warning = isDangerousShellCommand(input);
  // Safe calls retain classification coverage, not risk execution markers.
  if (warning === null) return { category: 'none' };
  const category = warning.includes('recursively')
    ? 'recursive_delete'
    : warning.includes('force-remove')
      ? 'force_delete'
      : warning.includes('database')
        ? 'database_destructive'
        : warning.includes('Kubernetes') || warning.includes('Terraform')
          ? 'infrastructure_destructive'
          : 'git_destructive';
  const data =
    result && typeof result === 'object'
      ? (result as Record<string, unknown>)
      : {};
  const pid = data['pid'];
  const exitCode = data['exitCode'];
  const started =
    (typeof pid === 'number' && pid > 0) ||
    typeof exitCode === 'number' ||
    data['processStarted'] === true;
  return {
    category,
    attempted: true,
    ...(started
      ? { executed: true }
      : data['processStarted'] === false
        ? { executed: false }
        : {}),
    execution_evidence: started
      ? 'process_started'
      : data['processStarted'] === false
        ? 'none'
        : 'unknown',
  };
}
