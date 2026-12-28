import { useEffect, useMemo, useRef } from 'react';
import type { Message } from '../../adapters/types';
import { getArtifactsByTurn } from '../artifacts/turnOutputSelectors';
import type { WebShellSessionArtifact } from '../artifacts/session-artifact-contract';

type TurnArtifacts = ReadonlyMap<string, readonly WebShellSessionArtifact[]>;
const EMPTY_TURN_ARTIFACTS: TurnArtifacts = new Map();

function sameArtifactList(
  left: readonly WebShellSessionArtifact[] | undefined,
  right: readonly WebShellSessionArtifact[],
): boolean {
  if (!left || left.length !== right.length) return false;
  for (let i = 0; i < right.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function stabilizeTurnArtifacts(
  previous: TurnArtifacts,
  next: TurnArtifacts,
): TurnArtifacts {
  if (next.size === 0) return EMPTY_TURN_ARTIFACTS;
  if (previous.size === next.size) {
    let unchanged = true;
    for (const [turnId, items] of next) {
      if (!sameArtifactList(previous.get(turnId), items)) {
        unchanged = false;
        break;
      }
    }
    if (unchanged) return previous;
  }
  const stabilized = new Map<string, readonly WebShellSessionArtifact[]>();
  for (const [turnId, items] of next) {
    const prevItems = previous.get(turnId);
    stabilized.set(
      turnId,
      sameArtifactList(prevItems, items) ? prevItems! : items,
    );
  }
  return stabilized;
}

export function useManagedTurnArtifacts(
  messages: readonly Message[],
  artifacts: readonly WebShellSessionArtifact[],
): TurnArtifacts {
  const previous = useRef(EMPTY_TURN_ARTIFACTS);
  const byTurn = useMemo(
    () =>
      artifacts.length === 0
        ? EMPTY_TURN_ARTIFACTS
        : stabilizeTurnArtifacts(
            previous.current,
            getArtifactsByTurn(messages, artifacts),
          ),
    [messages, artifacts],
  );
  useEffect(() => {
    previous.current = byTurn;
  }, [byTurn]);
  return byTurn;
}
