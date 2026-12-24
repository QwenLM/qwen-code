/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const workflow = parse(
  readFileSync('.github/workflows/qwen-triage.yml', 'utf8'),
);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function extractInlineProxy(jobName) {
  const job = workflow.jobs[jobName];
  expect(job).toBeDefined();
  const step = job.steps.find(
    (candidate) =>
      typeof candidate.run === 'string' &&
      candidate.run.includes('start_openai_proxy()'),
  );
  expect(step).toBeDefined();
  const match = step.run.match(
    /cat > "\$proxy_script" <<'NODE'\n([\s\S]*?)\n\s*NODE/,
  );
  if (match) return match[1];
  const pinStep = job.steps.find(
    (candidate) => candidate.name === 'Pin workflow model proxy',
  );
  expect(pinStep).toBeDefined();
  expect(pinStep.env).toEqual({ WORKFLOW_SHA: '${{ github.workflow_sha }}' });
  expect(pinStep.run).toContain(
    'git cat-file blob "${WORKFLOW_SHA}:.github/scripts/ci/review-openai-proxy.cjs" > "$pin_path"',
  );
  expect(step.run).not.toContain('VERIFY_PINNED_PROXY_PATH');
  expect(step.run).toContain('cp -- "$pinned_proxy" "$proxy_script"');
  return readFileSync('.github/scripts/ci/review-openai-proxy.cjs', 'utf8');
}

describe('qwen-triage inline OpenAI proxy request_id logging', () => {
  const lanes = [
    {
      job: 'triage',
      baseUrlEnv: 'OPENAI_BASE_URL',
      apiKeyEnv: 'OPENAI_API_KEY',
    },
    {
      job: 'tmux-testing',
      baseUrlEnv: 'REVIEW_OPENAI_BASE_URL',
      apiKeyEnv: 'REVIEW_OPENAI_API_KEY',
    },
    {
      job: 'verify',
      baseUrlEnv: 'REVIEW_OPENAI_BASE_URL',
      apiKeyEnv: 'REVIEW_OPENAI_API_KEY',
    },
  ];

  for (const lane of lanes) {
    it(`logs sanitized request_id and SSE response_id fallback in ${lane.job}`, async () => {
      const scriptSource = extractInlineProxy(lane.job);
      const dir = mkdtempSync(join(tmpdir(), `triage-proxy-${lane.job}-`));
      const scriptPath = join(dir, 'proxy.cjs');
      const portFile = join(dir, 'port');
      writeFileSync(scriptPath, scriptSource);

      let callCount = 0;
      const upstream = createServer(async (req, res) => {
        for await (const _chunk of req) {
          // drain request body
        }
        callCount += 1;
        if (callCount === 1) {
          res.writeHead(200, {
            'content-type': 'text/event-stream',
            'x-dashscope-request-id': 'ds-triage-1234',
          });
          res.end('data: {"id":"chatcmpl-1"}\n\ndata: [DONE]\n\n');
          return;
        }
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'x-request-id': 'bad::error::inject',
        });
        res.end('data: {"id":"chatcmpl-fallback-99","choices":[]}\n\n');
      });

      let child;
      try {
        upstream.listen(0, '127.0.0.1');
        await once(upstream, 'listening');

        child = spawn(process.execPath, [scriptPath, portFile], {
          env: {
            ...process.env,
            NO_PROXY: '127.0.0.1,localhost',
            no_proxy: '127.0.0.1,localhost',
            HTTPS_PROXY: '',
            HTTP_PROXY: '',
            https_proxy: '',
            http_proxy: '',
            [lane.baseUrlEnv]: `http://127.0.0.1:${upstream.address().port}/v1`,
            [lane.apiKeyEnv]: 'real-upstream-key',
            QWEN_PROXY_NONCE: 'test-nonce',
            PROXY_TOKEN: 'test-token',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });

        let stderr = '';
        child.stderr.on('data', (chunk) => {
          stderr += chunk.toString('utf8');
        });

        for (
          let attempt = 0;
          attempt < 100 && !statSync(portFile, { throwIfNoEntry: false });
          attempt++
        ) {
          await sleep(20);
        }
        const port = Number(readFileSync(portFile, 'utf8'));
        expect(port).toBeGreaterThan(0);

        for (let i = 0; i < 2; i++) {
          const response = await fetch(
            `http://127.0.0.1:${port}/v1/chat/completions`,
            {
              method: 'POST',
              headers: { authorization: 'Bearer test-token' },
              body: '{}',
            },
          );
          expect(response.status).toBe(200);
          await response.text();
        }

        expect(stderr).toContain(
          '[openai-proxy] req=1 status=200 request_id=ds-triage-1234',
        );
        expect(stderr).toContain(
          '[openai-proxy] req=2 status=200 request_id=-',
        );
        expect(stderr).not.toContain('bad::error::inject');
        expect(stderr).toContain(
          '[openai-proxy] req=2 response_id=chatcmpl-fallback-99',
        );
      } finally {
        if (child) {
          child.kill();
          if (child.exitCode === null) await once(child, 'exit');
        }
        upstream.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});
