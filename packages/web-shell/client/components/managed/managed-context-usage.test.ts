import { describe, expect, expectTypeOf, it } from 'vitest';
import type { DaemonSessionContextUsageStatus } from '@qwen-code/web-shell/daemon-react-sdk';
import type { ContextUsageReading } from '../artifacts/contextUsageView';
import { managedDiagnosticContextToUsageView } from './managed-context-usage';
import type { ManagedDiagnosticContextUsage } from './managed-agent-provider';
import { diagnosticContext } from './managed-diagnostics.test-fixtures';

function withContext(
  patch: Partial<NonNullable<ManagedDiagnosticContextUsage['context']>> = {},
): ManagedDiagnosticContextUsage {
  return {
    ...diagnosticContext,
    context: { ...diagnosticContext.context!, ...patch },
  };
}

describe('managedDiagnosticContextToUsageView', () => {
  it('keeps the daemon status structurally assignable to the neutral reading', () => {
    expectTypeOf<DaemonSessionContextUsageStatus>().toMatchTypeOf<ContextUsageReading>();
  });

  it('projects an available snapshot without fabricating absent facts', () => {
    const reading = managedDiagnosticContextToUsageView(
      withContext({
        inputTokens: 60_000,
        cachedTokens: 12_000,
        contextWindowSize: 200_000,
        details: [
          { category: 'builtinTools', name: 'read_file', tokens: 20 },
          { category: 'mcpTools', name: 'mcp_search', tokens: 10 },
          { category: 'instructionFiles', name: 'QWEN.md', tokens: 30 },
          { category: 'memoryFiles', name: 'auto memory', tokens: 5 },
          { category: 'skills', name: 'review', tokens: 5 },
          { category: 'messages', name: 'conversation', tokens: 200 },
        ],
      }),
    );
    expect(reading).not.toBeNull();
    expect(reading!.sessionId).toBe('s1');
    const usage = reading!.usage;
    expect(usage.modelName).toBe('model-a');
    expect(usage.totalTokens).toBe(60_000);
    expect(usage.contextWindowSize).toBe(200_000);
    expect(usage.contextWindowKnown).toBe(true);
    expect(usage.isEstimated).toBe(false);
    expect(usage.showDetails).toBe(true);
    expect(usage.breakdown).toEqual({
      systemPrompt: 100,
      builtinTools: 20,
      mcpTools: 10,
      instructionFiles: 30,
      memoryFiles: 0,
      skills: 5,
      startupContext: 0,
      messages: 200,
      cachedTokens: 12_000,
    });
    expect(usage.builtinTools).toEqual([{ name: 'read_file', tokens: 20 }]);
    expect(usage.mcpTools).toEqual([{ name: 'mcp_search', tokens: 10 }]);
    expect(usage.instructionFiles).toEqual([{ path: 'QWEN.md', tokens: 30 }]);
    expect(usage.memoryFiles).toEqual([{ path: 'auto memory', tokens: 5 }]);
    expect(usage.skills).toEqual([{ name: 'review', tokens: 5 }]);
    // The diagnostics contract carries no free space, autocompact buffer,
    // openable paths, or skill load state; none may be invented.
    expect(usage.breakdown.freeSpace).toBeUndefined();
    expect(usage.breakdown.autocompactBuffer).toBeUndefined();
    for (const row of [...usage.instructionFiles!, ...usage.memoryFiles]) {
      expect(row.absolutePath).toBeUndefined();
    }
    for (const skill of usage.skills) {
      expect(skill.loaded).toBeUndefined();
      expect(skill.bodyTokens).toBeUndefined();
    }
  });

  it('maps a null input total to zero and a null window to unknown', () => {
    const reading = managedDiagnosticContextToUsageView(
      withContext({ inputTokens: null, contextWindowSize: null }),
    );
    expect(reading!.usage.totalTokens).toBe(0);
    expect(reading!.usage.contextWindowSize).toBe(0);
    expect(reading!.usage.contextWindowKnown).toBe(false);
  });

  it('clamps negative counters and treats a non-positive window as unknown', () => {
    const reading = managedDiagnosticContextToUsageView(
      withContext({ inputTokens: -5, contextWindowSize: 0 }),
    );
    expect(reading!.usage.totalTokens).toBe(0);
    expect(reading!.usage.contextWindowKnown).toBe(false);
  });

  it('omits the cached annotation when the backend reports none', () => {
    const reading = managedDiagnosticContextToUsageView(
      withContext({ cachedTokens: null }),
    );
    expect(reading!.usage.breakdown.cachedTokens).toBeUndefined();
  });

  it('skips empty detail names and keeps partial availability readable', () => {
    const reading = managedDiagnosticContextToUsageView({
      ...withContext({
        details: [
          { category: 'builtinTools', name: '', tokens: 9 },
          { category: 'skills', name: 'review', tokens: 5 },
        ],
      }),
      availability: 'partial',
    });
    expect(reading!.usage.builtinTools).toEqual([]);
    expect(reading!.usage.skills).toEqual([{ name: 'review', tokens: 5 }]);
  });

  it.each(['not_recorded', 'unsupported'] as const)(
    'fails closed on %s availability',
    (availability) => {
      expect(
        managedDiagnosticContextToUsageView({
          ...diagnosticContext,
          availability,
        }),
      ).toBeNull();
    },
  );

  it('fails closed on a missing snapshot or schema mismatch', () => {
    expect(
      managedDiagnosticContextToUsageView({
        ...diagnosticContext,
        context: null,
      }),
    ).toBeNull();
    expect(
      managedDiagnosticContextToUsageView({
        ...diagnosticContext,
        schemaVersion: 2 as unknown as 1,
      }),
    ).toBeNull();
  });
});
