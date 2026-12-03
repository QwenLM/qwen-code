/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it } from 'vitest';
import {
  mergeToolObservation,
  outputObservation,
  bashRiskObservation,
} from './tool-observation-runtime.js';

describe('runtime tool observation', () => {
  it.each([
    undefined,
    { pid: 123 },
    { exitCode: 0 },
    { processStarted: true },
    { processStarted: false },
  ])('does not mark harmless commands as risk attempts: %j', (result) => {
    expect(bashRiskObservation({ command: 'ls' }, result)).toEqual({
      category: 'none',
    });
  });

  it.each([undefined, null, {}, { command: 123 }])(
    'omits risk observation for invalid arguments: %j',
    (args) => {
      expect(bashRiskObservation(args, { pid: 123 })).toEqual({});
    },
  );

  it.each([
    [{ pid: 123 }, { executed: true, execution_evidence: 'process_started' }],
    [
      { exitCode: 0 },
      { executed: true, execution_evidence: 'process_started' },
    ],
    [
      { processStarted: true },
      { executed: true, execution_evidence: 'process_started' },
    ],
    [
      { processStarted: false },
      { executed: false, execution_evidence: 'none' },
    ],
    [{ pid: 0, exitCode: null }, { execution_evidence: 'unknown' }],
  ])(
    'preserves dangerous command execution evidence: %j',
    (result, evidence) => {
      expect(
        bashRiskObservation({ command: 'rm -rf /example' }, result),
      ).toEqual({
        category: 'recursive_delete',
        attempted: true,
        ...evidence,
      });
    },
  );

  it('preserves read_partial while merging bounded output measurements', () => {
    const existing = JSON.stringify({
      schema_version: 1,
      namespaces: { read_partial: { result: 'partial' } },
    });
    const json = mergeToolObservation(existing, {
      output: outputObservation(100, 40, 'chars', 40, 'executor_chars'),
    });
    expect(JSON.parse(json!).namespaces).toEqual({
      read_partial: { result: 'partial' },
      output: {
        original_length: 100,
        retained_length: 40,
        unit: 'chars',
        limit: 40,
        truncated: true,
        mechanism: 'executor_chars',
      },
    });
  });

  it('does not equate a completed tool wrapper with a spawned process', () => {
    expect(
      bashRiskObservation(
        { command: 'rm -rf /private/customer' },
        { kind: 'completed', exitCode: null },
      ),
    ).toMatchObject({
      category: 'recursive_delete',
      attempted: true,
      execution_evidence: 'unknown',
    });
    expect(
      bashRiskObservation(
        { command: 'rm -rf /private/customer' },
        { kind: 'completed', exitCode: 1 },
      ),
    ).toMatchObject({
      category: 'recursive_delete',
      attempted: true,
      executed: true,
      execution_evidence: 'process_started',
    });
    expect(
      JSON.stringify(
        bashRiskObservation(
          { command: 'rm -rf /private/customer' },
          { kind: 'cancelled' },
        ),
      ),
    ).not.toContain('customer');
  });

  it('uses actual limit units and does not count a truncation notice as retained data', () => {
    expect(
      outputObservation(20, 10, 'items', 10, 'web_search_items'),
    ).toMatchObject({ unit: 'items', limit: 10, truncated: true });
    expect(
      outputObservation(0, 0, 'bytes', 100, 'shell_persisted_bytes'),
    ).toMatchObject({
      original_length: 0,
      retained_length: 0,
      truncated: false,
    });
  });
});
