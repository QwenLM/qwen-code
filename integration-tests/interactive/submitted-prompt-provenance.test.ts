/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import {
  fakeToolCall,
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import {
  TestRig,
  type,
  applyContainerSandboxNoProxy,
  fakeServerHostOptions,
} from '../test-helper.js';

interface CapturedHookInput {
  hook_event_name?: unknown;
  prompt?: unknown;
  submitted_prompt?: unknown;
}

describe('submitted prompt provenance', () => {
  let fakeServer: FakeOpenAIServer | undefined;
  let rig: TestRig;
  let savedQwenHome: string | undefined;
  let savedTrustedFoldersPath: string | undefined;
  let restoreNoProxy: () => void;

  beforeEach(() => {
    rig = new TestRig();
    savedQwenHome = process.env['QWEN_HOME'];
    savedTrustedFoldersPath = process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
    restoreNoProxy = applyContainerSandboxNoProxy();
  });

  afterEach(async () => {
    await fakeServer?.close();
    fakeServer = undefined;
    restoreNoProxy();
    await rig.cleanup();
    if (savedQwenHome === undefined) {
      delete process.env['QWEN_HOME'];
    } else {
      process.env['QWEN_HOME'] = savedQwenHome;
    }
    if (savedTrustedFoldersPath === undefined) {
      delete process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
    } else {
      process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = savedTrustedFoldersPath;
    }
  });

  it('keeps expanded file content out of submitted_prompt and runs once per user message', async () => {
    const submittedPrompt = '@context.txt Inspect this context.';
    const fileCanary = 'EXPANDED_FILE_CANARY_7585';

    await rig.setup('submitted-prompt-provenance', {
      settings: {
        memory: {
          enableManagedAutoMemory: false,
          enableManagedAutoDream: false,
        },
        security: {
          auth: {
            selectedType: 'openai',
          },
        },
      },
    });
    const qwenHome = join(rig.testDir!, '.qwen-home');
    const trustedFoldersPath = join(qwenHome, 'trustedFolders.json');
    rig.mkdir('.qwen-home');
    rig.createFile(
      '.qwen-home/settings.json',
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [
            {
              hooks: [
                {
                  type: 'command',
                  command: 'node capture-hook-input.mjs',
                },
              ],
            },
          ],
        },
      }),
    );
    rig.createFile(
      '.qwen-home/trustedFolders.json',
      JSON.stringify({ [rig.testDir!]: 'TRUST_FOLDER' }),
    );
    process.env['QWEN_HOME'] = qwenHome;
    process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = trustedFoldersPath;
    rig.createFile('context.txt', fileCanary);
    const toolFile = rig.createFile('tool-result.txt', 'tool result');
    rig.createFile(
      'capture-hook-input.mjs',
      [
        "import { appendFileSync } from 'node:fs';",
        "let input = '';",
        "process.stdin.setEncoding('utf8');",
        'for await (const chunk of process.stdin) input += chunk;',
        "appendFileSync('hook-inputs.jsonl', `${input.trimEnd()}\\n`);",
        "process.stdout.write('{}');",
      ].join('\n'),
    );

    fakeServer = await startFakeOpenAIServer(
      ({ requestIndex }) =>
        requestIndex === 0
          ? {
              toolCalls: [
                fakeToolCall(
                  'read_file',
                  { file_path: toolFile },
                  'call_submitted_prompt_e2e',
                ),
              ],
            }
          : { content: 'PROVENANCE_E2E_DONE' },
      fakeServerHostOptions(),
    );

    const { ptyProcess, promise } = rig.runInteractive(
      '--auth-type',
      'openai',
      '--openai-api-key',
      'fake-key',
      '--openai-base-url',
      fakeServer.baseUrl,
      '--model',
      'fake-model',
    );

    try {
      const isReady = await rig.waitForText('Type your message', 30_000);
      expect(isReady, 'CLI did not start in interactive mode').toBe(true);

      await type(ptyProcess, submittedPrompt);
      await type(ptyProcess, '\r');

      const completed = await rig.waitForText('PROVENANCE_E2E_DONE', 30_000);
      expect(completed, 'Fake model turn did not complete').toBe(true);

      const capturedPrompt = await rig.poll(
        () => {
          try {
            return rig.readFile('hook-inputs.jsonl').trim().length > 0;
          } catch {
            return false;
          }
        },
        15_000,
        200,
      );
      expect(capturedPrompt, 'Expected the user prompt hook to run').toBe(true);

      const inputs = rig
        .readFile('hook-inputs.jsonl')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as CapturedHookInput);

      // The tool continuation is not a fresh user message, so the hook runs
      // once for this turn.
      expect(inputs).toHaveLength(1);
      expect(inputs[0]).toMatchObject({
        hook_event_name: 'UserPromptSubmit',
        submitted_prompt: submittedPrompt,
      });
      expect(inputs[0]?.prompt).toEqual(expect.stringContaining(fileCanary));
      expect(inputs[0]?.submitted_prompt).not.toEqual(
        expect.stringContaining(fileCanary),
      );
    } finally {
      ptyProcess.kill();
      await promise;
    }
  });

  it('omits submitted_prompt when an unchanged prompt is recalled from history', async () => {
    const prompt = 'Describe the shape of a green tile.';

    await rig.setup('submitted-prompt-provenance-history-recall', {
      settings: {
        memory: {
          enableManagedAutoMemory: false,
          enableManagedAutoDream: false,
        },
        security: {
          auth: {
            selectedType: 'openai',
          },
        },
      },
    });
    const qwenHome = join(rig.testDir!, '.qwen-home');
    const trustedFoldersPath = join(qwenHome, 'trustedFolders.json');
    rig.mkdir('.qwen-home');
    rig.createFile(
      '.qwen-home/settings.json',
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [
            {
              hooks: [
                {
                  type: 'command',
                  command: 'node capture-hook-input.mjs',
                },
              ],
            },
          ],
          Stop: [
            {
              hooks: [
                {
                  type: 'command',
                  command: 'node capture-stop.mjs',
                },
              ],
            },
          ],
        },
      }),
    );
    rig.createFile(
      '.qwen-home/trustedFolders.json',
      JSON.stringify({ [rig.testDir!]: 'TRUST_FOLDER' }),
    );
    process.env['QWEN_HOME'] = qwenHome;
    process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = trustedFoldersPath;
    rig.createFile(
      'capture-hook-input.mjs',
      [
        "import { appendFileSync } from 'node:fs';",
        "let input = '';",
        "process.stdin.setEncoding('utf8');",
        'for await (const chunk of process.stdin) input += chunk;',
        "appendFileSync('hook-inputs.jsonl', `${input.trimEnd()}\\n`);",
        "process.stdout.write('{}');",
      ].join('\n'),
    );
    rig.createFile(
      'capture-stop.mjs',
      [
        "import { appendFileSync } from 'node:fs';",
        'for await (const _chunk of process.stdin) { /* drain */ }',
        "appendFileSync('stop-events.jsonl', 'stop\\n');",
        "process.stdout.write('{}');",
      ].join('\n'),
    );

    fakeServer = await startFakeOpenAIServer(
      ({ requestIndex }) => ({
        content:
          requestIndex === 0 ? 'RECALL_TURN_1_DONE' : 'RECALL_TURN_2_DONE',
      }),
      fakeServerHostOptions(),
    );

    const { ptyProcess, promise } = rig.runInteractive(
      '--auth-type',
      'openai',
      '--openai-api-key',
      'fake-key',
      '--openai-base-url',
      fakeServer.baseUrl,
      '--model',
      'fake-model',
    );

    const readJsonl = (file: string): CapturedHookInput[] => {
      try {
        return rig
          .readFile(file)
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as CapturedHookInput);
      } catch {
        return [];
      }
    };

    try {
      const isReady = await rig.waitForText('Type your message', 30_000);
      expect(isReady, 'CLI did not start in interactive mode').toBe(true);

      await type(ptyProcess, prompt);
      await type(ptyProcess, '\r');

      const turn1Done = await rig.waitForText('RECALL_TURN_1_DONE', 30_000);
      expect(turn1Done, 'First fake model turn did not complete').toBe(true);

      const turn1Stopped = await rig.poll(
        () => {
          try {
            return (
              rig
                .readFile('stop-events.jsonl')
                .trim()
                .split('\n')
                .filter(Boolean).length >= 1
            );
          } catch {
            return false;
          }
        },
        15_000,
        100,
      );
      expect(turn1Stopped, 'Expected first turn Stop hook to fire').toBe(true);

      // Allow Ink to settle back into idle prompt state before recalling history.
      await new Promise((resolve) => setTimeout(resolve, 600));
      ptyProcess.write('\x1b[A');
      await new Promise((resolve) => setTimeout(resolve, 300));
      ptyProcess.write('\r');

      const turn2Done = await rig.waitForText('RECALL_TURN_2_DONE', 30_000);
      expect(turn2Done, 'Recalled turn did not complete').toBe(true);

      const capturedTwo = await rig.poll(
        () => readJsonl('hook-inputs.jsonl').length >= 2,
        15_000,
        100,
      );
      expect(
        capturedTwo,
        'Expected both turns to trigger UserPromptSubmit',
      ).toBe(true);

      const inputs = readJsonl('hook-inputs.jsonl');
      expect(inputs).toHaveLength(2);
      expect(inputs[0]).toMatchObject({
        hook_event_name: 'UserPromptSubmit',
        prompt,
        submitted_prompt: prompt,
      });
      expect(inputs[1]).toMatchObject({
        hook_event_name: 'UserPromptSubmit',
        prompt,
      });
      expect(inputs[1]).not.toHaveProperty('submitted_prompt');
    } finally {
      ptyProcess.kill();
      await promise;
    }
  });
});
