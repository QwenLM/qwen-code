import type { UseAssistantFeedbackResult } from './useAssistantFeedback';

// Standalone transcripts only support readonly and document rendering.
const inactive: UseAssistantFeedbackResult = {
  ratings: {},
  rate: () => undefined,
  ratingForTurn: () => undefined,
};

export function useAssistantFeedback(): UseAssistantFeedbackResult {
  return inactive;
}
