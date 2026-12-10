import type { getTranslator } from '../i18n';

// Match the daemon's BTW_MAX_INPUT_LENGTH, which the SDK does not export.
export const BTW_MAX_INPUT_LENGTH = 4_096;

export function formatContextualSelectionQuestion(
  t: ReturnType<typeof getTranslator>,
  selection: string,
  supplement = '',
): string {
  const question = supplement.trim();
  return t('assistant.explainSelectionQuestion', {
    hasSupplement: question ? 1 : 0,
    selection: JSON.stringify({
      selection,
      ...(question ? { question } : {}),
    }),
  }).trim();
}
