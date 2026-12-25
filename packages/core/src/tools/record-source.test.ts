/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { runWithAgentContext } from '../agents/runtime/agent-context.js';
import { runWithTeammateIdentity } from '../agents/team/identity.js';
import type { Config } from '../config/config.js';
import {
  getCodeModeResultProjection,
  runWithCodeModeFields,
} from '../code-mode/tool-call-runtime.js';
import { SessionSourceService } from '../services/session-sources.js';
import { RecordSourceTool } from './record-source.js';

function tool(persist = vi.fn(async () => undefined)) {
  const service = new SessionSourceService({
    sessionId: 'test',
    workspaceCwd: () => '/workspace',
    load: async () => ({}),
    persist,
  });
  const config = { getSessionSourceService: () => service } as Config;
  return { tool: new RecordSourceTool(config), service, persist };
}

const input = {
  title: 'Reference',
  locator: {
    type: 'workspace_file' as const,
    workspacePath: 'does-not-need-to-exist.md',
  },
};

describe('record_source', () => {
  it('leaves delegated session registration to the daemon and host', () => {
    const { tool: sourceTool } = tool();
    expect(() =>
      sourceTool.build({
        title: 'Test',
        locator: {
          type: 'session',
          scope: 'external',
          sessionId: 'one',
          targetKey: 'test',
        },
      }),
    ).toThrow();
  });

  it('acknowledges the persisted source ID without reading the file or creating an artifact', async () => {
    const { tool: sourceTool, persist, service } = tool();
    const result = await sourceTool
      .build(input)
      .execute(AbortSignal.timeout(1000));
    const source = (await service.list()).sources[0]!;
    expect(persist).toHaveBeenCalledOnce();
    expect(result.llmContent).toBe(`Reference added: ${source.id}`);
    expect(result.artifacts).toBeUndefined();
    const nested = await runWithCodeModeFields(() =>
      sourceTool.build(input).execute(AbortSignal.timeout(1000)),
    );
    expect(nested.llmContent).toEqual(result.llmContent);
    expect(nested.returnDisplay).toEqual(result.returnDisplay);
    expect(
      getCodeModeResultProjection(nested)?.(String(result.llmContent)),
    ).toEqual({
      output: result.llmContent,
      sourceId: source.id,
    });
    expect(result.error).toBeUndefined();
  });

  it('returns an ordinary tool error when persistence fails and does not claim registration succeeded', async () => {
    const { tool: sourceTool, service } = tool(
      vi.fn(async () => {
        throw new Error('disk full');
      }),
    );
    const result = await sourceTool
      .build(input)
      .execute(AbortSignal.timeout(1000));
    expect(result.error?.message).toBe(
      'Source metadata could not be persisted',
    );
    expect(result.llmContent).not.toContain('Reference added');
    expect((await service.list()).sources).toEqual([]);
  });

  it.each(['subagent', 'teammate'])(
    'rejects direct %s execution against the parent service while keeping top-level registration available',
    async (context) => {
      const { tool: sourceTool, service, persist } = tool();
      const execute = () =>
        sourceTool.build(input).execute(AbortSignal.timeout(1000));
      const result =
        context === 'subagent'
          ? await runWithAgentContext('workflow-subagent', execute)
          : await runWithTeammateIdentity(
              {
                agentId: 'scribe@demo',
                agentName: 'scribe',
                teamName: 'demo',
                isTeamLead: false,
              },
              execute,
            );

      expect(result.error?.message).toBe(
        'Only the top-level session can register sources',
      );
      expect(result.llmContent).not.toContain('Reference added');
      expect(persist).not.toHaveBeenCalled();
      expect((await service.list()).sources).toEqual([]);

      const parentResult = await sourceTool
        .build(input)
        .execute(AbortSignal.timeout(1000));
      expect(parentResult.error).toBeUndefined();
      expect(persist).toHaveBeenCalledOnce();
      expect((await service.list()).sources).toHaveLength(1);
    },
  );

  it('rejects attachment locators, unknown input fields and invalid URLs before execution', () => {
    const { tool: sourceTool } = tool();
    for (const value of [
      {
        title: 'Upload',
        locator: { type: 'attachment' as const, attachmentId: 'id' },
      },
      { ...input, workspaceCwd: '/other' },
      {
        title: 'Secret',
        locator: {
          type: 'url' as const,
          url: 'https://name:password@example.com',
        },
      },
    ])
      expect(sourceTool.validateToolParams(value)).not.toBeNull();
  });
});
