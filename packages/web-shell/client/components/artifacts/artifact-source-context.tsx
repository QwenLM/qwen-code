/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createContext,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import type { WebShellLinkedSourceArtifact } from './session-artifact-contract';

type ObservedState = 'changed' | 'unavailable';
type Observation = { version: string; state: ObservedState };
const empty = new Map<string, Observation>();
function useObservations() {
  const [observations, setObservations] = useState(empty);
  return useMemo(() => ({ observations, setObservations }), [observations]);
}

const ArtifactSourceContext = createContext<
  ReturnType<typeof useObservations> | undefined
>(undefined);

export function ArtifactSourceProvider({ children }: { children: ReactNode }) {
  const observations = useObservations();
  return (
    <ArtifactSourceContext.Provider value={observations}>
      {children}
    </ArtifactSourceContext.Provider>
  );
}

export function sourceVersion(link?: WebShellLinkedSourceArtifact) {
  return link
    ? JSON.stringify([
        link.sourceArtifactId,
        link.workspacePath,
        link.sourceRevision,
        link.sourceSha256,
        link.state,
        link.artifact?.revision,
        link.artifact?.updatedAt,
        link.artifact?.canReadContent,
        link.artifact?.contentStatus,
      ])
    : '';
}

export function useSourceObservation(
  sessionId: string | undefined,
  artifactId: string,
  link?: WebShellLinkedSourceArtifact,
) {
  const shared = useContext(ArtifactSourceContext);
  const local = useObservations();
  const { observations, setObservations } = shared ?? local;
  const key = JSON.stringify([sessionId, artifactId]);
  const version = sourceVersion(link);
  const observation = observations.get(key);
  const observedState =
    observation?.version === version ? observation.state : undefined;
  function observe(state: ObservedState) {
    setObservations((previous) => {
      const last = previous.get(key);
      if (last?.version === version && last.state === 'unavailable') {
        return previous;
      }
      return new Map(previous).set(key, { version, state });
    });
  }
  return { observedState, observe, sourceKey: key + version };
}
