/**
 * cli production files that still import values from the core package root.
 *
 * Used by eslint.config.js to exempt these files from the rule that sends cli
 * imports to the core module defining each symbol. The list only shrinks:
 * remove an entry when its file moves off the package root, and never add one.
 *
 * See: https://github.com/QwenLM/qwen-code/issues/10908
 */
export const legacyCoreBarrelImports = [
  'packages/cli/src/acp-integration/acpAgent.ts',
  'packages/cli/src/acp-integration/session/Session.ts',
  'packages/cli/src/acp-integration/skill-management.ts',
  'packages/cli/src/llm.tsx',
  'packages/cli/src/nonInteractiveCli.ts',
  'packages/cli/src/ui/AppContainer.tsx',
  'packages/cli/src/ui/hooks/slashCommandProcessor.ts',
  'packages/cli/src/ui/hooks/use-llm-stream.ts',
  'packages/cli/src/ui/opentui/live-session.ts',
  'packages/cli/src/ui/startInteractiveUI.tsx',
];
