/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { Config } from '../config/config.js';
import type { ContextMemoryEntry } from '../context-usage/types.js';
import {
  createEmptyLoadedSettings,
  makeFakeConfig,
} from '../test-utils/config.js';
import {
  getProjectInstructionBytes,
  getProjectRuleRoots,
  markProjectInstructionBytes,
  markProjectRuleRoots,
} from '../utils/projectInstructionBudget.js';
import {
  buildStartupMemoryPrefix,
  createStartupMemoryContext,
  getStartupMemoryEntries,
  renderUserContextText,
} from './context-injection.js';

function fakeConfig(overrides: Record<string, unknown>): Config {
  return Object.assign(makeFakeConfig(), overrides);
}

function configWithStartupMemory(sdkMemory?: Record<string, string>): Config {
  const bytes = { agentsMd: 12, rules: 8 };
  return fakeConfig({
    getMemoryContextManager: () => ({
      getUserContext: () =>
        markProjectInstructionBytes(
          { agentsMd: '实际指令', currentDate: 'today' },
          bytes,
        ),
      getProjectInstructionBytes: () => bytes,
    }),
    getSdkMemoryContext: () => sdkMemory,
  });
}

describe('startup instruction budget metadata', () => {
  it('carries the allocation into the runtime prefix without serializing it', () => {
    const context = createStartupMemoryContext(
      configWithStartupMemory({ autoMemory: 'remembered' }),
    );
    const [message] = buildStartupMemoryPrefix(context);

    expect(Object.keys(context ?? {})).toEqual([
      'agentsMd',
      'currentDate',
      'autoMemory',
    ]);
    expect(getProjectInstructionBytes({ ...message })).toEqual({
      agentsMd: 12,
      rules: 8,
    });
    expect(
      getProjectInstructionBytes(JSON.parse(JSON.stringify(message))),
    ).toBeUndefined();
  });

  it('omits the native allocation when SDK context replaces its instructions', () => {
    const context = createStartupMemoryContext(
      configWithStartupMemory({ agentsMd: 'replacement' }),
    );
    const [message] = buildStartupMemoryPrefix(context);

    expect(context?.['agentsMd']).toBe('replacement');
    expect(getProjectInstructionBytes(message)).toBeUndefined();
  });

  it('attaches instruction bytes only to the instructions block and returns a clean empty prefix when context is empty', () => {
    const bytes = { agentsMd: 40, rules: 10 };
    const richContext = markProjectRuleRoots(
      markProjectInstructionBytes(
        { agentsMd: 'repo rules', autoMemory: 'remembered' },
        bytes,
      ),
      ['/repo'],
    );
    const richPrefix = buildStartupMemoryPrefix(richContext);

    expect(richPrefix).toHaveLength(2);
    expect(getProjectInstructionBytes(richPrefix[0])).toEqual(bytes);
    expect(getProjectInstructionBytes(richPrefix[1])).toBeUndefined();
    expect(getProjectRuleRoots(richPrefix[0])).toEqual(['/repo']);

    const emptyContext = markProjectRuleRoots({}, ['/repo']);
    const emptyPrefix = buildStartupMemoryPrefix(emptyContext);

    expect(emptyPrefix).toEqual([]);
    expect(getProjectRuleRoots(emptyContext)).toEqual(['/repo']);
  });
});

const entry = (
  renderedText: string,
  fileType: ContextMemoryEntry['fileType'] = 'instruction',
): ContextMemoryEntry => ({
  label: 'memory.md',
  path: `/memory/${fileType}.md`,
  fileType,
  scope: fileType === 'sdk_memory' ? 'sdk' : 'project',
  renderedText,
});

describe('startup memory entries', () => {
  it('returns the rendered entries directly and keeps the full prefix text', () => {
    const entries = [
      entry('Contents of rules:\n# autoMemory\nbody with headings'),
      entry('Contents of MEMORY.md:\ntruncated memory', 'auto_memory'),
    ];
    const context = {
      agentsMd: `<loaded_context>\n${entries[0].renderedText}\n</loaded_context>`,
      autoMemory: entries[1].renderedText,
      modelDecisionRules: 'Shared rule instructions\n- /rules/review.md: API reviews',
      currentDate: "Today's date is 2026-09-03.",
    };
    const config = fakeConfig({
      getMemoryContextManager: () => ({
        getUserContext: () => context,
        getContextUsageMemoryEntries: () => entries,
      }),
    });
    const frozen = createStartupMemoryContext(config)!;
    expect(Object.isFrozen(frozen)).toBe(true);
    expect(getStartupMemoryEntries(config)).toEqual(entries);
    const prefix = buildStartupMemoryPrefix(frozen);
    const { agentsMd, ...background } = context;
    expect(prefix).toMatchObject([
      { message: { content: expect.stringContaining(agentsMd) } },
      { message: { content: renderUserContextText(background) } },
    ]);
  });

  it('reads live manager state rather than binding to an old prefix', () => {
    let current = entry('old rendered memory');
    const config = fakeConfig({
      getMemoryContextManager: () => ({
        getUserContext: () => ({ agentsMd: current.renderedText }),
        getContextUsageMemoryEntries: () => [current],
      }),
    });
    expect(getStartupMemoryEntries(config)).toEqual([current]);
    current = entry('new rendered memory');
    expect(getStartupMemoryEntries(config)).toEqual([current]);
  });

  it('suppresses native auto-memory text and entries without suppressing other memory', () => {
    const rules = entry('project rules');
    const auto = entry('native auto memory', 'auto_memory');
    const sdk = entry('SDK memory', 'sdk_memory');
    const config = fakeConfig({
      getMemoryContextManager: () => ({
        getUserContext: () => ({ agentsMd: rules.renderedText, autoMemory: auto.renderedText }),
        getContextUsageMemoryEntries: () => [rules, auto],
      }),
      shouldSuppressNativeAutoMemoryForSdk: () => true,
      getSdkMemoryContext: () => ({ sdkMemory: sdk.renderedText }),
      getSdkMemoryContextUsageEntries: () => [sdk],
    });
    expect(getStartupMemoryEntries(config)).toEqual([rules, sdk]);
    const prefix = buildStartupMemoryPrefix(createStartupMemoryContext(config));
    expect(JSON.stringify(prefix)).not.toContain(auto.renderedText);
  });

  it('keeps zero-budget SDK file headers as entry text', () => {
    const sdk = entry('## empty\nPath: /memory/sdk_memory.md\n\n', 'sdk_memory');
    const config = fakeConfig({
      getSdkMemoryContext: () => ({ sdkMemory: `# Persistent memory\n\n${sdk.renderedText}` }),
      getSdkMemoryContextUsageEntries: () => [sdk],
    });
    expect(getStartupMemoryEntries(config)).toEqual([sdk]);
  });

  it('drops native entries whose context key is overridden by SDK injection', () => {
    const native = entry('native rules');
    const sdk = entry('SDK supplied context', 'sdk_memory');
    const config = fakeConfig({
      getMemoryContextManager: () => ({
        getUserContext: () => ({ agentsMd: native.renderedText }),
        getContextUsageMemoryEntries: () => [native],
      }),
      getSdkMemoryContext: () => ({ agentsMd: sdk.renderedText }),
      getSdkMemoryContextUsageEntries: () => [sdk],
    });
    expect(getStartupMemoryEntries(config)).toEqual([sdk]);
  });

  it('clears Config metadata with SDK context and captures immutable entries', () => {
    const config = new Config({
      loadedSettings: createEmptyLoadedSettings(),
      sessionId: 'memory-entries',
      targetDir: '/tmp',
      cwd: '/tmp',
      debugMode: false,
      model: 'test-model',
    });
    const entries = [entry('first SDK context', 'sdk_memory')];
    config.setSdkMemoryContext({ sdkMemory: entries[0].renderedText });
    config.setSdkMemoryContextUsageEntries(entries);
    expect(getStartupMemoryEntries(config)[0].renderedText).toBe('first SDK context');
    entries.length = 0;
    expect(config.getSdkMemoryContextUsageEntries()).toHaveLength(1);
    config.setSdkMemoryContext({ sdkMemory: 'replacement' });
    expect(config.getSdkMemoryContextUsageEntries()).toEqual([]);
    config.setSdkMemoryContextUsageEntries([entry('replacement', 'sdk_memory')]);
    config.setSdkMemoryContext(undefined);
    expect(config.getSdkMemoryContextUsageEntries()).toEqual([]);
    expect(getStartupMemoryEntries(config)).toEqual([]);
  });
});
