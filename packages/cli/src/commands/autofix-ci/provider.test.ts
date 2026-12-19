/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const ghMocks = vi.hoisted(() => ({
  ensureLocalAuth: vi.fn(),
  setGhHost: vi.fn(),
  gh: vi.fn(),
  ghAsync: vi.fn(),
  ghWithInput: vi.fn(),
}));

vi.mock('../review/lib/gh.js', () => ({
  ...ghMocks,
  isGhAuthError: () => false,
  GH_NOT_AUTHENTICATED_MESSAGE: 'not authenticated',
}));

import { GitHubActionsCiProvider } from './provider.js';

const BASE = { host: 'github.com', owner: 'acme', repo: 'demo' };

beforeEach(() => {
  vi.clearAllMocks();
});

describe('GitHubActionsCiProvider', () => {
  it('lists run jobs with pagination and per_page=30 instead of a 100-job page', async () => {
    ghMocks.ghAsync.mockImplementation(async (args: string[]) => {
      if (args.some((arg) => arg.includes('per_page=100'))) {
        throw new Error('HTTP 502 Bad Gateway');
      }
      expect(args).toContain('--paginate');
      expect(args).toContain(
        'repos/acme/demo/actions/runs/42/jobs?per_page=30',
      );
      return [
        '{"id":1,"name":"unit","status":"completed","conclusion":"failure","html_url":"https://x/1","steps":[{"name":"test","status":"completed","conclusion":"failure","number":1}]}',
        '{"id":2,"name":"lint","status":"completed","conclusion":"success","html_url":"https://x/2","steps":[]}',
      ].join('\n');
    });

    const jobs = await new GitHubActionsCiProvider().listRunJobs({
      ...BASE,
      runId: 42,
    });

    expect(jobs).toHaveLength(2);
    expect(jobs[0]).toMatchObject({ id: 1, name: 'unit' });
    expect(jobs[0]!.steps[0]).toMatchObject({ name: 'test' });
  });

  it('requests job logs with --allow-escape-sequences, strips ANSI, and clamps non-finite maxLines', async () => {
    ghMocks.ghAsync.mockResolvedValue(
      `\u001b[31mFAIL src/a.test.ts\u001b[0m\n${Array.from(
        { length: 40 },
        (_, i) => `line ${i}`,
      ).join('\n')}`,
    );

    const log = await new GitHubActionsCiProvider().fetchJobLog({
      ...BASE,
      jobId: 5,
      jobName: 'tests',
      maxLines: Number.NaN,
    });

    expect(ghMocks.ghAsync).toHaveBeenCalledWith([
      'api',
      '--allow-escape-sequences',
      'repos/acme/demo/actions/jobs/5/logs',
    ]);
    expect(log).not.toContain('\u001b');
    expect(log).toContain('FAIL src/a.test.ts');
  });

  it('falls back to the bare logs API when --allow-escape-sequences is unsupported', async () => {
    ghMocks.ghAsync
      .mockRejectedValueOnce(
        Object.assign(new Error('failed'), {
          stderr: 'unknown flag: --allow-escape-sequences',
        }),
      )
      .mockResolvedValueOnce('ok line\n');

    const log = await new GitHubActionsCiProvider().fetchJobLog({
      ...BASE,
      jobId: 5,
      jobName: 'tests',
      maxLines: 50,
    });

    expect(log).toContain('ok line');
    expect(ghMocks.ghAsync).toHaveBeenNthCalledWith(2, [
      'api',
      'repos/acme/demo/actions/jobs/5/logs',
    ]);
  });

  it('reruns failed jobs through a non-retrying POST request', async () => {
    ghMocks.ghWithInput.mockReturnValue('');

    await new GitHubActionsCiProvider().rerunFailedJobs({
      ...BASE,
      runId: 77,
    });

    expect(ghMocks.ghWithInput).toHaveBeenCalledWith(
      '',
      'api',
      '-X',
      'POST',
      'repos/acme/demo/actions/runs/77/rerun-failed-jobs',
    );
    expect(ghMocks.gh).not.toHaveBeenCalled();
  });
});
