/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createContext, useContext, type ReactNode } from 'react';
import type { WebShellLinkedSourceArtifact } from './session-artifact-contract';

const ArtifactSourceContext = createContext<
  WebShellLinkedSourceArtifact | undefined
>(undefined);

export function ArtifactSourceProvider({
  children,
  linkedSource,
}: {
  children: ReactNode;
  linkedSource?: WebShellLinkedSourceArtifact;
}) {
  return (
    <ArtifactSourceContext.Provider value={linkedSource}>
      {children}
    </ArtifactSourceContext.Provider>
  );
}

export function useArtifactLinkedSource() {
  return useContext(ArtifactSourceContext);
}
