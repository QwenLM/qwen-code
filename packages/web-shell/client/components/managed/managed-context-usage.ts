import type {
  ContextUsageMemoryDetail,
  ContextUsageReading,
  ContextUsageSkillDetail,
  ContextUsageToolDetail,
  ContextUsageView,
} from '../artifacts/contextUsageView';
import type { ManagedDiagnosticContextUsage } from './managed-agent-provider';

/**
 * Project a Managed diagnostics context snapshot into the neutral context
 * usage reading. Fail closed: an unusable availability, a missing snapshot,
 * or a schema mismatch yields null, and facts the contract does not carry
 * (free space, autocompact buffer, skill load state, openable file paths)
 * stay absent instead of being fabricated.
 */
export function managedDiagnosticContextToUsageView(
  value: ManagedDiagnosticContextUsage,
): ContextUsageReading | null {
  if (
    value.schemaVersion !== 1 ||
    (value.availability !== 'available' && value.availability !== 'partial')
  ) {
    return null;
  }
  const context = value.context;
  if (!context) return null;

  const builtinTools: ContextUsageToolDetail[] = [];
  const mcpTools: ContextUsageToolDetail[] = [];
  const instructionFiles: ContextUsageMemoryDetail[] = [];
  const memoryFiles: ContextUsageMemoryDetail[] = [];
  const skills: ContextUsageSkillDetail[] = [];
  for (const entry of context.details) {
    if (!entry.name) continue;
    switch (entry.category) {
      case 'builtinTools':
        builtinTools.push({ name: entry.name, tokens: entry.tokens });
        break;
      case 'mcpTools':
        mcpTools.push({ name: entry.name, tokens: entry.tokens });
        break;
      case 'instructionFiles':
        instructionFiles.push({ path: entry.name, tokens: entry.tokens });
        break;
      case 'memoryFiles':
        memoryFiles.push({ path: entry.name, tokens: entry.tokens });
        break;
      case 'skills':
        skills.push({ name: entry.name, tokens: entry.tokens });
        break;
    }
  }

  const contextWindowSize =
    context.contextWindowSize != null && context.contextWindowSize > 0
      ? context.contextWindowSize
      : 0;
  const usage: ContextUsageView = {
    modelName: context.model,
    totalTokens:
      context.inputTokens != null ? Math.max(0, context.inputTokens) : 0,
    contextWindowSize,
    contextWindowKnown: contextWindowSize > 0,
    breakdown: {
      systemPrompt: context.breakdown.systemPrompt,
      builtinTools: context.breakdown.builtinTools,
      mcpTools: context.breakdown.mcpTools,
      instructionFiles: context.breakdown.instructionFiles,
      memoryFiles: context.breakdown.memoryFiles,
      skills: context.breakdown.skills,
      startupContext: context.breakdown.startupContext,
      messages: context.breakdown.messages,
      ...(context.cachedTokens != null
        ? { cachedTokens: context.cachedTokens }
        : {}),
    },
    builtinTools,
    mcpTools,
    instructionFiles,
    memoryFiles,
    skills,
    isEstimated: false,
    showDetails: true,
  };
  return { sessionId: value.sessionId, usage };
}
