/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactNode } from 'react';
import {
  MessageSenderProvider,
  useMessageSenderContextValue,
} from './messageSenderContext';
import { useSenderCatalogRevision } from './useSenderCatalogRevision';

type MessageSenderContextProps = Parameters<
  typeof useMessageSenderContextValue
>[0];

export type MessageSenderProviderHostProps = Omit<
  MessageSenderContextProps,
  'catalogRevision'
> & { children: ReactNode };

/**
 * Owns the sender context and its catalog subscription. Keeping it out of the
 * host component means a catalog revision re-renders this wrapper and the
 * sender-line consumers only; the transcript passed as `children` stays
 * referentially stable and bails out.
 */
export function MessageSenderProviderHost({
  children,
  ...contextProps
}: MessageSenderProviderHostProps) {
  const catalogRevision = useSenderCatalogRevision(contextProps.client);
  const value = useMessageSenderContextValue({
    ...contextProps,
    catalogRevision,
  });
  return (
    <MessageSenderProvider value={value}>{children}</MessageSenderProvider>
  );
}
