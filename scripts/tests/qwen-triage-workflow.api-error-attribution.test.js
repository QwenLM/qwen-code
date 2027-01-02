/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const workflow = parse(
  readFileSync('.github/workflows/qwen-triage.yml', 'utf8'),
);

function getTriageStep(name) {
  const step = workflow.jobs.triage.steps.find(
    (candidate) => candidate.name === name,
  );
  expect(step).toBeDefined();
  return step;
}

function parseGithubOutput(raw) {
  const outputs = {};
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const heredoc = line.match(/^([A-Za-z0-9_]+)<<(.+)$/);
    if (heredoc) {
      const [, key, delim] = heredoc;
      const bodyLines = [];
      for (i += 1; i < lines.length && lines[i] !== delim; i++) {
        bodyLines.push(lines[i]);
      }
      outputs[key] = bodyLines.join('\n');
      continue;
    }
    const eq = line.indexOf('=');
    if (eq > 0) {
      outputs[line.slice(0, eq)] = line.slice(eq + 1);
    }
  }
  return outputs;
}

function runResultExtractor(jsonlLines) {
  const runStep = getTriageStep('Run Qwen Triage');
  const match = runStep.run.match(
    /(node -e '[^']*' "\$RUNNER_TEMP\/triage-results\/output\.jsonl")/,
  );
  expect(match).not.toBeNull();

  const dir = mkdtempSync(join(tmpdir(), 'triage-result-extract-'));
  try {
    const resultsDir = join(dir, 'triage-results');
    mkdirSync(resultsDir, { recursive: true });
    if (jsonlLines !== null) {
      writeFileSync(
        join(resultsDir, 'output.jsonl'),
        `${jsonlLines.join('\n')}\n`,
      );
    }
    const ghOut = join(dir, 'github-output');
    writeFileSync(ghOut, '');

    const res = spawnSync('bash', ['-c', match[1]], {
      encoding: 'utf8',
      env: {
        ...process.env,
        RUNNER_TEMP: dir,
        GITHUB_OUTPUT: ghOut,
      },
    });
    expect(res.status).toBe(0);
    return parseGithubOutput(readFileSync(ghOut, 'utf8'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runCheckResponse(env) {
  const checkStep = getTriageStep('Check triage response');
  expect(checkStep.env?.TERMINAL_REASON).toBe(
    '${{ steps.triage.outputs.terminal_reason }}',
  );
  expect(checkStep.env?.ERROR_MESSAGE).toBe(
    '${{ steps.triage.outputs.error_message }}',
  );
  const res = spawnSync('bash', ['-c', checkStep.run], {
    encoding: 'utf8',
    env: {
      ...process.env,
      RESPONSE: '',
      TERMINAL_REASON: '',
      ERROR_MESSAGE: '',
      TRIAGE_OUTCOME: 'failure',
      ...env,
    },
  });
  return { status: res.status, out: `${res.stdout}${res.stderr}` };
}

describe('qwen-triage mid-run API error attribution (#22078)', () => {
  it('attributes stream-json api_error result frames to the API error instead of global CLI install', () => {
    const extracted = runResultExtractor([
      JSON.stringify({ type: 'system', subtype: 'init' }),
      JSON.stringify({ type: 'result', result: 'stale intermediate result' }),
      JSON.stringify({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        terminal_reason: 'api_error',
        duration_ms: 178256,
        num_turns: 26,
        error: {
          message:
            '[API Error: Malformed Qwen4 tool call: text outside a parameter]',
        },
      }),
    ]);

    expect(extracted.summary).toBe('');
    expect(extracted.terminal_reason).toBe('api_error');
    expect(extracted.error_message).toBe(
      '[API Error: Malformed Qwen4 tool call: text outside a parameter]',
    );

    const checked = runCheckResponse({
      RESPONSE: extracted.summary,
      TERMINAL_REASON: extracted.terminal_reason,
      ERROR_MESSAGE: extracted.error_message,
      TRIAGE_OUTCOME: 'failure',
    });

    expect(checked.status).toBe(1);
    expect(checked.out).toContain('title=Triage aborted by an API error');
    expect(checked.out).toContain(
      '[API Error: Malformed Qwen4 tool call: text outside a parameter]',
    );
    expect(checked.out).not.toContain('Triage did not start');
    expect(checked.out).not.toContain('global CLI install');
  });

  it('attributes non-API mid-run result errors without blaming CLI installation', () => {
    const extracted = runResultExtractor([
      JSON.stringify({
        type: 'result',
        subtype: 'error_max_turns',
        is_error: true,
        terminal_reason: 'max_turns',
        error: { message: 'Reached maximum session turns.' },
      }),
    ]);

    const checked = runCheckResponse({
      RESPONSE: extracted.summary,
      TERMINAL_REASON: extracted.terminal_reason,
      ERROR_MESSAGE: extracted.error_message,
      TRIAGE_OUTCOME: 'failure',
    });

    expect(checked.status).toBe(1);
    expect(checked.out).toContain('title=Triage aborted during execution');
    expect(checked.out).toContain('max_turns: Reached maximum session turns.');
    expect(checked.out).not.toContain('Triage did not start');
  });

  it('keeps Triage did not start when output.jsonl is absent (pre-launch crash)', () => {
    const extracted = runResultExtractor(null);
    expect(extracted).toEqual({
      summary: '',
      terminal_reason: '',
      error_message: '',
    });

    const checked = runCheckResponse({
      RESPONSE: extracted.summary,
      TERMINAL_REASON: extracted.terminal_reason,
      ERROR_MESSAGE: extracted.error_message,
      TRIAGE_OUTCOME: 'failure',
    });

    expect(checked.status).toBe(1);
    expect(checked.out).toContain('title=Triage did not start');
    expect(checked.out).toContain('global CLI install');
  });

  it('neutralizes newlines, percent-escapes, and :: markers in error messages', () => {
    const extracted = runResultExtractor([
      JSON.stringify({
        type: 'result',
        is_error: true,
        terminal_reason: 'api_error',
        error: {
          message:
            '[API Error: bad]\n::error title=pwned::boom%0A::warning::leak',
        },
      }),
    ]);

    const checked = runCheckResponse({
      RESPONSE: extracted.summary,
      TERMINAL_REASON: extracted.terminal_reason,
      ERROR_MESSAGE: extracted.error_message,
      TRIAGE_OUTCOME: 'failure',
    });

    expect(checked.status).toBe(1);
    const nonEmptyLines = checked.out.trim().split('\n');
    expect(nonEmptyLines).toHaveLength(1);
    expect(nonEmptyLines[0]).toMatch(
      /^::error title=Triage aborted by an API error::/,
    );
    expect(nonEmptyLines[0]).not.toContain('::error title=pwned::');
    expect(nonEmptyLines[0]).not.toContain('%0A');
    expect(nonEmptyLines[0]).not.toContain('::warning::');
  });

  it('attributes Next 1.x stream-json errors[] and error_code frames to API errors (#23547 H7)', () => {
    const extracted = runResultExtractor([
      JSON.stringify({ type: 'system', subtype: 'init' }),
      JSON.stringify({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        error_code: 'concurrency_limit_exceeded',
        errors: [
          '429 concurrency_limit_exceeded: too many concurrent requests',
        ],
      }),
    ]);

    expect(extracted.summary).toBe('');
    expect(extracted.terminal_reason).toBe('api_error');
    expect(extracted.error_message).toBe(
      '429 concurrency_limit_exceeded: too many concurrent requests',
    );

    const checked = runCheckResponse({
      RESPONSE: extracted.summary,
      TERMINAL_REASON: extracted.terminal_reason,
      ERROR_MESSAGE: extracted.error_message,
      TRIAGE_OUTCOME: 'failure',
    });

    expect(checked.status).toBe(1);
    expect(checked.out).toContain('title=Triage aborted by an API error');
    expect(checked.out).toContain('concurrency_limit_exceeded');
    expect(checked.out).not.toContain('Triage did not start');
  });

  it('prefixes provider error_code when absent from Next errors[] and keeps non-API Next failures distinct', () => {
    const providerFailure = runResultExtractor([
      JSON.stringify({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        error_code: '140',
        errors: ['HTTP 503 Service Unavailable'],
      }),
    ]);
    expect(providerFailure.terminal_reason).toBe('api_error');
    expect(providerFailure.error_message).toBe(
      '[140] HTTP 503 Service Unavailable',
    );

    const hookBlocked = runResultExtractor([
      JSON.stringify({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        error_code: 'hook_blocked',
        errors: ['Hook rejected the input'],
      }),
    ]);
    expect(hookBlocked.terminal_reason).toBe('hook_blocked');
    expect(hookBlocked.error_message).toBe(
      '[hook_blocked] Hook rejected the input',
    );

    const checkedHook = runCheckResponse({
      RESPONSE: hookBlocked.summary,
      TERMINAL_REASON: hookBlocked.terminal_reason,
      ERROR_MESSAGE: hookBlocked.error_message,
      TRIAGE_OUTCOME: 'failure',
    });
    expect(checkedHook.status).toBe(1);
    expect(checkedHook.out).toContain('title=Triage aborted during execution');
    expect(checkedHook.out).not.toContain('Triage aborted by an API error');
    expect(checkedHook.out).not.toContain('Triage did not start');
  });
});
