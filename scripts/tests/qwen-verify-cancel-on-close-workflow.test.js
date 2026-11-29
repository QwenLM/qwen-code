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

const workflowPath = '.github/workflows/qwen-verify-cancel-on-close.yml';
const rawWorkflow = readFileSync(workflowPath, 'utf8');
const doc = parse(rawWorkflow);

describe('qwen-verify-cancel-on-close workflow', () => {
  it('triggers only on pull_request_target closed with minimal permissions and no checkout', () => {
    expect(doc.on).toEqual({
      pull_request_target: { types: ['closed'] },
    });
    expect(doc.permissions).toEqual({});
    const job = doc.jobs['cancel-verify'];
    expect(job['runs-on']).toBe('ubuntu-latest');
    expect(job['timeout-minutes']).toBe(5);
    expect(job.permissions).toEqual({ actions: 'write' });
    expect(job.if).toContain("github.repository == 'QwenLM/qwen-code'");
    expect(job.if).toContain(
      'github.event.pull_request.head.repo.full_name == github.repository',
    );
    expect(rawWorkflow).not.toContain('actions/checkout');
    // Never interpolate PR event expressions directly into the shell body.
    const step = job.steps[0];
    expect(step.run).not.toContain('${{');
    expect(step.env.PR_NUMBER).toBe('${{ github.event.pull_request.number }}');
  });

  it('cancels only unfinished pull_request_target verify runs for the closed PR', () => {
    const script = doc.jobs['cancel-verify'].steps[0].run;
    const dir = mkdtempSync(join(tmpdir(), 'verify-cancel-close-'));
    try {
      const cancels = join(dir, 'cancels.log');
      const summary = join(dir, 'summary.md');
      writeFileSync(cancels, '');
      writeFileSync(summary, '');

      // Stub `gh` serving realistic GitHub REST responses:
      // - 1001: in_progress verify run for PR 42 -> MUST cancel
      // - 1002: queued verify run for PR 42, ALSO returned under in_progress
      //         (status-transition overlap) -> MUST cancel ONCE
      // - 1003: in_progress run for PR 42 whose verify job is `skipped`
      //         (triage-only run) -> MUST NOT cancel
      // - 1004: in_progress verify run for another PR (9999) -> MUST NOT cancel
      // - 1005: issue_comment run whose pull_requests happens to include 42
      //         -> MUST NOT cancel
      // - 1006: queued verify run for PR 42 whose cancel returns HTTP 409
      //         (already finished) -> MUST NOT fail the step
      writeFileSync(
        join(dir, 'gh'),
        `#!/usr/bin/env bash
all="$*"
if [[ "$all" == *"actions/runs/"*"/cancel"* ]]; then
  rid="$(printf '%s' "$all" | sed -E 's#.*actions/runs/([0-9]+)/cancel.*#\\1#')"
  printf '%s\\n' "$rid" >> "$CANCELS_LOG"
  if [ "$rid" = "1006" ]; then
    echo "gh: Cannot cancel a workflow run that is completed (HTTP 409)" >&2
    exit 1
  fi
  echo '{}'
  exit 0
fi
if [[ "$all" == *"workflows/qwen-triage.yml/runs"* ]]; then
  case "$all" in
    *"status=in_progress"*)
      cat <<'JSON'
{"workflow_runs":[
  {"id":1001,"event":"pull_request_target","pull_requests":[{"number":42}]},
  {"id":1002,"event":"pull_request_target","pull_requests":[{"number":42}]},
  {"id":1003,"event":"pull_request_target","pull_requests":[{"number":42}]},
  {"id":1004,"event":"pull_request_target","pull_requests":[{"number":9999}]},
  {"id":1005,"event":"issue_comment","pull_requests":[{"number":42}]}
]}
JSON
      ;;
    *"status=queued"*)
      cat <<'JSON'
{"workflow_runs":[
  {"id":1002,"event":"pull_request_target","pull_requests":[{"number":42}]},
  {"id":1006,"event":"pull_request_target","pull_requests":[{"number":42}]}
]}
JSON
      ;;
    *) echo '{"workflow_runs":[]}' ;;
  esac
  exit 0
fi
if [[ "$all" == *"actions/runs/"*"/jobs"* ]]; then
  rid="$(printf '%s' "$all" | sed -E 's#.*actions/runs/([0-9]+)/jobs.*#\\1#')"
  case "$rid" in
    1001) echo '{"jobs":[{"name":"authorize","status":"completed"},{"name":"verify","status":"in_progress"}]}' ;;
    1002) echo '{"jobs":[{"name":"authorize","status":"completed"},{"name":"verify","status":"queued"}]}' ;;
    1003) echo '{"jobs":[{"name":"triage","status":"in_progress"},{"name":"verify","status":"completed","conclusion":"skipped"}]}' ;;
    1006) echo '{"jobs":[{"name":"verify","status":"pending"}]}' ;;
    *) echo '{"jobs":[{"name":"verify","status":"in_progress"}]}' ;;
  esac
  exit 0
fi
exit 0
`,
        { mode: 0o755 },
      );

      const work = join(dir, 'work');
      mkdirSync(work, { recursive: true });
      const res = spawnSync('bash', ['-c', script], {
        cwd: work,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH}`,
          CANCELS_LOG: cancels,
          GH_TOKEN: 'x',
          GITHUB_REPOSITORY: 'QwenLM/qwen-code',
          GITHUB_STEP_SUMMARY: summary,
          PR_NUMBER: '42',
        },
      });
      expect(res.status, res.stderr).toBe(0);
      const cancelledIds = readFileSync(cancels, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean);
      expect(cancelledIds).toEqual(['1001', '1002', '1006']);
      expect(readFileSync(summary, 'utf8')).toContain(
        'cancelled 2 active verify run(s)',
      );

      // Malformed / empty PR_NUMBER must refuse without any cancel call.
      writeFileSync(cancels, '');
      const bad = spawnSync('bash', ['-c', script], {
        cwd: work,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH}`,
          CANCELS_LOG: cancels,
          GH_TOKEN: 'x',
          GITHUB_REPOSITORY: 'QwenLM/qwen-code',
          GITHUB_STEP_SUMMARY: summary,
          PR_NUMBER: '42; rm -rf /',
        },
      });
      expect(bad.status, bad.stderr).toBe(0);
      expect(readFileSync(cancels, 'utf8')).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
