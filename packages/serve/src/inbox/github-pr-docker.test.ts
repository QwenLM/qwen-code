/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it, vi, onTestFinished } from 'vitest';
import { dockerPrIsolation } from './github-pr-isolation.js';

it.skipIf(!process.env['PR_DOCKER_TEST_IMAGE']).each([16, 1])(
  'runs private Docker ACP through Flash with a %i request budget',
  async (maxRequests) => {
    const root = await mkdtemp(join(tmpdir(), 'pr-docker-'));
    onTestFinished(async () => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      await rm(root, { recursive: true, force: true });
    });
    vi.stubEnv('HOME', root);
    vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file');
    const repository = 'example.invalid/team/repo';
    await writeFile(
      join(root, '.gitconfig'),
      `[url "file://${root}"]\n insteadOf = https://${repository}.git\n`,
    );
    const git = (...args: string[]) =>
      execFileSync(
        'git',
        [
          '-c',
          'user.name=test',
          '-c',
          'user.email=test@example.invalid',
          ...args,
        ],
        { cwd: root, encoding: 'utf8' },
      ).trim();
    git('init', '--template=', '-q', '-b', 'release/1');
    await writeFile(join(root, 'a'), 'old\n');
    const marker = randomUUID();
    await writeFile(join(root, 'source'), marker);
    git('add', 'a', 'source');
    git('commit', '-qm', 'base');
    const baseSha = git('rev-parse', 'HEAD');
    await writeFile(join(root, 'target-only'), 'unrelated');
    git('add', 'target-only');
    git('commit', '-qm', 'advance target');
    const baseRefOid = git('rev-parse', 'HEAD');
    git('switch', '-qc', 'change', baseSha);
    await writeFile(join(root, 'a'), 'new\n');
    git('add', 'a');
    git('commit', '-qm', 'change');
    const headSha = git('rev-parse', 'HEAD');
    git('update-ref', 'refs/pull/42/head', headSha);
    const model = 'fixture-flash';
    const modelServiceId = `${model}(openai)`;
    const reads = ['/trusted/review.diff', '/work/source'];
    const upstream = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => {
        const read = reads.shift();
        const delta = read
          ? {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: `read_${reads.length}`,
                  type: 'function',
                  function: {
                    name: 'read_file',
                    arguments: JSON.stringify({ file_path: read }),
                  },
                },
              ],
            }
          : { role: 'assistant', content: 'not a report' };
        const chunk = {
          id: 'one',
          object: 'chat.completion.chunk',
          model,
          created: 1,
          choices: [
            { index: 0, delta, finish_reason: read ? 'tool_calls' : 'stop' },
          ],
        };
        return new Response(
          `data: ${JSON.stringify(chunk)}\n\ndata: {"choices":[],"usage":{"prompt_tokens":6,"completion_tokens":4,"total_tokens":10}}\n\ndata: [DONE]\n\n`,
          { headers: { 'Content-Type': 'text/event-stream' } },
        );
      });
    const verifyAction = vi.fn(async () => {
      throw new Error('invalid report');
    });
    const isolation = dockerPrIsolation({
      image: process.env['PR_DOCKER_TEST_IMAGE']!,
      bundleDir: process.env['PR_DOCKER_TEST_BUNDLE'] ?? resolve('../../dist'),
      usageDir: join(root, 'usage'),
      maxRequests,
      maxTokens: 160,
      flashCatalog: new Map([
        [
          modelServiceId,
          {
            model,
            upstream: new URL('https://example.invalid/v1'),
            apiKey: 'fixture',
          },
        ],
      ]),
      budgetError: (code) => new Error(code),
      readRevision: async () => ({
        state: 'open',
        headSha,
        baseRefName: 'release/1',
        baseRefOid,
      }),
      verifyAction,
    });
    const sessionId = randomUUID();
    const workspaceCwd = '/work';
    const signal = AbortSignal.timeout(75000);
    const lease = await isolation.prepareIsolation(
      { workspaceCwd },
      {
        repository,
        headSha,
        prNumber: 42,
        action: 'review',
        modelServiceId,
        sessionId,
        publish: false,
      },
      signal,
    );
    try {
      const child = await lease.bridge.spawnOrAttach({
        startupConfig: { modelServiceId },
        sessionScope: 'thread',
        workspaceCwd,
        sessionId,
        sourceType: 'github_pr_task',
        sourceId: randomUUID(),
        automaticMemory: 'off',
      });
      expect(child.modelApplied).toBe(true);
      expect(child.startupConfigApplied?.modelServiceId).toBe(modelServiceId);
      const result = lease.bridge.sendPrompt(
        sessionId,
        {
          sessionId,
          _meta: { 'qwen.daemon.followupSuggestionCount': 0 },
          prompt: [{ type: 'text', text: lease.reviewInstructions }],
        },
        signal,
        { promptId: randomUUID() },
      );
      if (maxRequests === 1) {
        await expect(result).rejects.toThrow();
        expect(upstream).toHaveBeenCalledTimes(1);
        expect(lease.isCurrent()).toBe(false);
        await expect(lease.confirmCompletion('bad')).rejects.toThrow(
          'request_budget_exceeded',
        );
        return;
      }
      expect((await result).stopReason).toBe('end_turn');
      await new Promise((resolve) => setTimeout(resolve, 3000));
      expect(upstream).toHaveBeenCalledTimes(3);
      const bodies = upstream.mock.calls.map(([, init]) =>
        JSON.parse(String(init?.body)),
      );
      expect(Buffer.byteLength(JSON.stringify(bodies[0]))).toBeLessThan(
        16 * 1024,
      );
      expect(JSON.stringify(bodies[0])).toContain('offline PR reviewer');
      for (const request of bodies) {
        expect(request.model).toBe(model);
        expect(request.max_tokens).toBe(4096);
        expect(
          request.tools
            .map((t: { function: { name: string } }) => t.function.name)
            .sort(),
        ).toEqual(['glob', 'grep_search', 'read_file']);
      }
      const tools = bodies[2].messages.filter(
        (message: { role: string }) => message.role === 'tool',
      );
      expect(tools).toHaveLength(2);
      expect(JSON.stringify(tools[0])).toContain('diff --git a/a b/a');
      expect(JSON.stringify(tools[0])).not.toContain('target-only');
      expect(JSON.stringify(tools[1])).toContain(marker);
      await expect(lease.confirmCompletion()).rejects.toThrow(
        'Incomplete PR review',
      );
      expect(verifyAction).not.toHaveBeenCalled();
      await expect(lease.confirmCompletion('not a report')).rejects.toThrow(
        'invalid report',
      );
      expect(verifyAction).toHaveBeenCalledWith(
        expect.objectContaining({
          headSha,
          baseSha,
          review: {
            patch: expect.stringContaining('+new'),
            report: 'not a report',
          },
        }),
      );
    } finally {
      if (maxRequests === 1)
        await expect(lease.dispose()).rejects.toThrow(
          'request_budget_exceeded',
        );
      else await lease.dispose();
      expect(lease.isCurrent()).toBe(false);
    }
  },
  90000,
);
