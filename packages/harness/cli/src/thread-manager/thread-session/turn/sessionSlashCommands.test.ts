/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 会话 slash 处理的两条不变量。
 *
 * 1. **不继承 worker 的 `/plan` 封禁**。worker 版硬编码返回
 *    `'Plan mode is not available in headless mode.'`，而会话链自己实现了 `plan_mode_v1`
 *    ——照搬会让「控制请求能切进 plan 模式、用户在 prompt 里打 /plan 却被告知这个模式
 *    不存在」这个矛盾一直留着。
 * 2. **CommandService 按会话缓存**。worker 版每条消息新建一个、且 signal 建完即丢；
 *    常驻进程里那是每条消息的命令发现开销加一个无人回收的 controller。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  processUserInput,
  type Config,
  type ProcessInputFullContext,
} from '@qwen-code/core';
import { createAttachmentContext } from '../../../../../core/src/attachments/get-attachments.js';
import {
  emptySnapshotSource,
  testListedModel,
} from '../../../../../core/src/test-utils/listed-model.js';
import { createJpegBuffer } from '../../../../../core/src/test-utils/index.js';
import * as pdf from '../../../../../core/src/utils/pdf.js';
import { createMockConfig } from '../../../test-utils/mockConfig.js';

const commandService = {
  getCommands: vi.fn(() => []),
};
// 显式给出参数签名：mock 工厂要把实参原样转交，`(...args: unknown[])` 转发给一个
// 无参的 vi.fn 会撞 TS2556；而 `mock.calls[0][1]` 要断言 signal 身份，也需要第二个
// 参数在类型上存在。
const createService = vi.fn(
  async (_config: unknown, _signal?: AbortSignal) => commandService,
);
const handleSlash = vi.fn(
  async (
    _input: string,
    _signal: AbortSignal,
    _config: unknown,
    _settings: unknown,
  ) => undefined as unknown,
);

vi.mock('../../../nonInteractiveCliCommands.js', () => ({
  createNonInteractiveCommandService: (config: unknown, signal: AbortSignal) =>
    createService(config, signal),
  handleSlashCommand: (
    input: string,
    signal: AbortSignal,
    config: unknown,
    settings: unknown,
  ) => handleSlash(input, signal, config, settings),
}));

const {
  SessionBridgeSlashDecider,
  createSessionSlashHandler,
  parseCompactInvocation,
} = await import('./sessionSlashCommands.js');

function makeConfig() {
  return {
    getPermissionMode: () => 'default',
  } as never;
}

beforeEach(() => {
  createService.mockClear();
  handleSlash.mockClear();
  commandService.getCommands.mockClear();
});

describe('parseCompactInvocation（逐字镜像自 worker 版）', () => {
  it('认 /compact /compress /summarize 三个别名，并取出自定义指令', () => {
    expect(parseCompactInvocation('/compact')).toEqual({});
    expect(parseCompactInvocation('/compress')).toEqual({});
    expect(parseCompactInvocation('/summarize')).toEqual({});
    expect(parseCompactInvocation('/compact 只保留测试相关内容')).toEqual({
      customInstructions: '只保留测试相关内容',
    });
  });

  it('不认其它命令，返回 null 让它们走正常派发', () => {
    expect(parseCompactInvocation('/model foo')).toBeNull();
    expect(parseCompactInvocation('普通文本')).toBeNull();
  });
});

describe('createSessionSlashHandler', () => {
  it.each(
    ['', ' ', '\t '].flatMap((prefix) =>
      (['text', 'images'] as const).flatMap((mode) =>
        ['unknown', 'known'].map((command) => ({ prefix, mode, command })),
      ),
    ),
  )(
    'delivers PDF $mode once on $command command with prefix "$prefix"',
    async ({ prefix, mode, command }) => {
      const directory = mkdtempSync(path.join(tmpdir(), 'pdf-session-slash-'));
      const filename = path.join(directory, 'document.pdf');
      writeFileSync(filename, '%PDF');
      const config = {
        getPermissionMode: () => 'default',
        getHookSystem: () => undefined,
        storage: {
          getProjectTempDir: () => directory,
          getPlansDir: () => directory,
        },
        getSkillManager: () => ({ getModelVisibleSkills: () => [] }),
        getToolRegistry: () => ({ hasToolEnabled: () => false }),
        isWorkflowsEnabled: () => false,
        isTasksEnabled: () => false,
        getSkillListingMaxDescChars: () => 80,
        getSkillListingBudgetFraction: () => 0.1,
        getSkillVisibilityOverrides: () => undefined,
        getWorkflowKeywordTriggerEnabled: () => true,
        isUltracodeActive: () => false,
        getModel: () => 'pdf-model',
        getModelRequestIdentity: () => 'pdf-account',
        getCustomProviderRegistry: () => ({
          isCustomProviderModel: () => false,
        }),
        isConfiguredCustomProviderModelKey: () => false,
        getModelProviderManager: () => ({
          ...emptySnapshotSource.getModelProviderManager(),
          getModel: async () =>
            testListedModel('pdf-model', { is_vl: mode === 'images' }),
        }),
      } as unknown as Config;
      const attachmentCtx = createAttachmentContext(directory, 'pdf-session');
      attachmentCtx.config = config;
      const handler = createSessionSlashHandler(config, {});
      const signal = new AbortController().signal;
      const context: ProcessInputFullContext = {
        config,
        attachmentCtx,
        signal,
        cwd: directory,
        sessionId: 'pdf-session',
        messages: [],
        externalContext: { effectiveModel: 'pdf-model' },
        hookCoordinator: {
          fireBefore: async () => null,
          fireAfter: async () => null,
          fireStopFailure: async () => {},
          dispose: () => {},
        },
        onSlashCommand: (input, preceding, images, attachments) =>
          handler(input, preceding, images, attachments, {
            signal,
            promptId: 'pdf-prompt',
            userMessageUuid: 'pdf-user',
          }),
      };
      handleSlash.mockResolvedValue(
        command === 'unknown'
          ? {
              type: 'unknown_command_fallback',
              commandName: 'unknown',
              availableCommandNames: [],
              availableCommandCount: 0,
            }
          : { type: 'query', content: [{ text: 'Read @document.pdf' }] },
      );
      const jpeg = await createJpegBuffer(32, 32);
      const read = vi.spyOn(pdf, 'readPDF').mockImplementation(async () => {
        if (mode === 'text')
          return {
            type: 'text',
            backend: 'wasm',
            originalSize: 4,
            pageCount: 1,
            firstPage: 1,
            lastPage: 1,
            lastCompletePage: 1,
            truncated: false,
            nextPage: null,
            content: 'CHECKPOINT: 137',
          };
        const outputDir = mkdtempSync(path.join(directory, 'images-'));
        writeFileSync(path.join(outputDir, 'page-00000001.jpg'), jpeg);
        return {
          type: 'images',
          backend: 'wasm',
          originalSize: 4,
          pageCount: 1,
          firstPage: 1,
          lastPage: 1,
          outputDir,
        };
      });
      try {
        const input = `${prefix}/${command} @document.pdf`;
        const result = await processUserInput(
          { input, commandMode: 'prompt' },
          context,
        );
        expect(result.shouldQuery).toBe(true);
        if (command === 'unknown') {
          expect(
            result.messages.filter((message) => message.type === 'user'),
          ).toMatchObject([
            { message: { content: input } },
            {
              isMeta: true,
              message: {
                content: expect.stringContaining('so it did not run'),
              },
            },
          ]);
        } else {
          expect(JSON.stringify(result.messages)).toContain(
            'Read @document.pdf',
          );
        }
        const files = result.messages.filter(
          (message) =>
            message.type === 'attachment' &&
            ['file', 'pdf_file', 'already_read_file'].includes(
              message.attachment.type,
            ),
        );
        expect(files).toHaveLength(1);
        expect(files[0]).toMatchObject({
          attachment:
            mode === 'text'
              ? { type: 'file', content: 'CHECKPOINT: 137' }
              : {
                  type: 'pdf_file',
                  pages: [{ base64: jpeg.toString('base64') }],
                },
        });
        expect(read).toHaveBeenCalledTimes(1);
        if (mode === 'text') {
          context.messages.push(...result.messages);
          const repeated = await processUserInput(
            { input, commandMode: 'prompt' },
            context,
          );
          expect(
            repeated.messages.filter(
              (message) =>
                message.type === 'attachment' &&
                message.attachment.type === 'already_read_file',
            ),
          ).toHaveLength(1);
          expect(read).toHaveBeenCalledTimes(1);
          for (const cache of [
            attachmentCtx.readFileState,
            attachmentCtx.fileReadState,
          ]) {
            expect(cache.get(filename)?.content).toBe('CHECKPOINT: 137');
          }
        }
      } finally {
        read.mockRestore();
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it('/plan 不被 headless 文案拒掉（worker 版的行为是错的）', async () => {
    handleSlash.mockResolvedValueOnce(undefined);
    const handler = createSessionSlashHandler(makeConfig(), {});
    const result = await handler('/plan', [], [], [], {
      signal: new AbortController().signal,
      promptId: 'p1',
      userMessageUuid: 'u1',
    } as never);
    // 不认就落回纯文本（false），而不是编一个「这个模式不存在」的错误回执。
    expect(result).toBe(false);
    const text = JSON.stringify(result);
    expect(text).not.toContain('not available in headless mode');
  });

  it('/compact 交回执行内核，不在这里处理', async () => {
    const handler = createSessionSlashHandler(makeConfig(), {});
    const result = await handler('/compact', [], [], [], {
      signal: new AbortController().signal,
      promptId: 'p1',
      userMessageUuid: 'u1',
    } as never);
    expect(result).toBe(false);
    expect(handleSlash).not.toHaveBeenCalled();
  });

  it('stores the full resolved name when a top-level directory contains spaces', async () => {
    const handler = createSessionSlashHandler(makeConfig(), {});
    handleSlash.mockResolvedValueOnce({
      type: 'query',
      content: 'Deploy',
      isMeta: true,
      skillActivation: {
        skillName: 'web admin:deploy',
        activationSource: 'slash_command',
      },
    });
    const result = await handler('/web admin:deploy staging', [], [], [], {
      signal: new AbortController().signal,
    } as never);
    const first = result && result.messages[0];
    const metadata = first && first.type === 'user' && first.message.content;
    expect(metadata).toContain(
      '<command-name>/web admin:deploy</command-name>',
    );
    expect(metadata).toContain('<command-args>staging</command-args>');
  });

  it('tags slash skill body messages with invokedSkill and omits it when elided', async () => {
    const config = createMockConfig({
      getPermissionMode: () => 'default',
      getSkillManager: () =>
        ({
          getSkill: (name: string) =>
            name === 'review'
              ? { location: '/project/.qoder/skills/review/SKILL.md' }
              : null,
        }) as ReturnType<Config['getSkillManager']>,
    });
    const handler = createSessionSlashHandler(config, {});
    const meta = {
      signal: new AbortController().signal,
      promptId: 'p1',
      userMessageUuid: 'u1',
    } as never;

    handleSlash.mockResolvedValueOnce({
      type: 'query',
      content: 'Base directory for this skill: /project/.qoder/skills/review\n\nBody',
      isMeta: true,
      commandInvocationId: 'inv-1',
      skillActivation: {
        skillName: 'review',
        activationSource: 'slash_command',
        bodyDedupHit: false,
      },
    });
    const loaded = await handler('/review', [], [], [], meta);
    expect(loaded).not.toBe(false);
    if (loaded !== false) {
      expect(loaded.messages[0]?.type === 'user' ? loaded.messages[0].invokedSkill : undefined).toBeUndefined();
      expect(loaded.messages[1]?.type === 'user' ? loaded.messages[1].invokedSkill : undefined).toEqual({
        name: 'review',
        path: '/project/.qoder/skills/review/SKILL.md',
      });
    }

    handleSlash.mockResolvedValueOnce({
      type: 'query',
      content: 'Skill /review is already loaded above; instructions unchanged.',
      isMeta: true,
      commandInvocationId: 'inv-2',
      skillActivation: {
        skillName: 'review',
        activationSource: 'slash_command',
        bodyDedupHit: true,
      },
    });
    const elided = await handler('/review', [], [], [], meta);
    expect(elided).not.toBe(false);
    if (elided !== false) {
      expect(elided.messages[1]?.type === 'user' ? elided.messages[1].invokedSkill : undefined).toBeUndefined();
    }
  });
});

describe('SessionBridgeSlashDecider 的 CommandService 缓存', () => {
  it('多次判定只建一次 service，且用的是会话给的 signal', async () => {
    const sessionSignal = new AbortController().signal;
    const decider = new SessionBridgeSlashDecider(makeConfig(), sessionSignal);
    await decider.decide('/usage');
    await decider.decide('/compact');
    await decider.decide('/model foo');
    expect(createService).toHaveBeenCalledTimes(1);
    expect(createService.mock.calls[0][1]).toBe(sessionSignal);
  });

  it('invalidate 之后重建（命令面随插件/skill 重载变化）', async () => {
    const decider = new SessionBridgeSlashDecider(
      makeConfig(),
      new AbortController().signal,
    );
    await decider.decide('/usage');
    decider.invalidate();
    await decider.decide('/usage');
    expect(createService).toHaveBeenCalledTimes(2);
  });

  it('不是 slash command 时返回 null（按纯文本落下去）', async () => {
    const decider = new SessionBridgeSlashDecider(
      makeConfig(),
      new AbortController().signal,
    );
    expect(await decider.decide('普通文本')).toBeNull();
  });
});
