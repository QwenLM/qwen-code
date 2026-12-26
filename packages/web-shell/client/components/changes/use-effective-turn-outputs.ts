import { useMemo } from 'react';
import {
  TURN_OUTPUT_KINDS,
  type TurnOutputKind,
} from '../artifacts/TurnOutputs';

export function useEffectiveTurnOutputKinds(
  messageTurnOutputs: readonly TurnOutputKind[] | undefined,
  allowFileOutputs: boolean,
): readonly TurnOutputKind[] | undefined {
  return useMemo(
    () =>
      allowFileOutputs
        ? messageTurnOutputs
        : (messageTurnOutputs ?? TURN_OUTPUT_KINDS).filter(
            (kind) => kind !== 'file',
          ),
    [messageTurnOutputs, allowFileOutputs],
  );
}
