import { createContext } from 'react';

import type { ParsedPromptLink } from '../utils/prompt-link';

export const StandaloneContext = createContext(false);
export const PromptLinkContext = createContext<{
  link: ParsedPromptLink;
  dismiss: () => void;
} | null>(null);
export const PromptLinkManagerContext = createContext<(() => void) | null>(
  null,
);
