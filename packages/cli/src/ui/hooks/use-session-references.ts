/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PartListUnion } from '@google/genai';
import type { Config, SteerInput } from '@qwen-code/qwen-code-core';
import { SendMessageType } from '@qwen-code/qwen-code-core/core/client.js';
import { useCallback, useEffect, useRef, type RefObject } from 'react';
import {
  SessionReferenceScope,
  stripSessionReferenceParts,
} from '../../runtime/session-references.js';
import { normalizePartList } from '../../utils/normalize-part-list.js';

interface TurnOptions {
  promptId: string;
  type: SendMessageType;
  signal: AbortSignal;
  foreground: boolean;
  steerInput?: SteerInput;
  getSteerInput?: (signal: AbortSignal) => Promise<SteerInput | undefined>;
}

export function useSessionReferences(
  config: Config,
  renderedSessionId: string | undefined,
  idle: boolean,
  submitting: RefObject<boolean>,
  cancelled: RefObject<boolean>,
) {
  const ownerRef = useRef<
    | { sessionId: string; promptId: string; scope: SessionReferenceScope }
    | undefined
  >(undefined);
  const lastPromptRef = useRef<
    { sessionId: string; promptId: string; ids: readonly string[] } | undefined
  >(undefined);
  const close = useCallback(async (sessionId?: string) => {
    const owner = ownerRef.current;
    if (!owner || (sessionId !== undefined && owner.sessionId !== sessionId)) {
      return;
    }
    await owner.scope.close();
    if (ownerRef.current === owner) ownerRef.current = undefined;
  }, []);

  useEffect(() => {
    if (idle && !submitting.current) void close();
  }, [idle, submitting, close]);
  useEffect(() => {
    const sessionId = config.getSessionId();
    return () => {
      void close(sessionId);
    };
  }, [config, renderedSessionId, close]);

  const prepare = useCallback(
    async (query: PartListUnion, options: TurnOptions) => {
      const { promptId, type, signal, foreground, steerInput, getSteerInput } =
        options;
      if (!foreground) {
        lastPromptRef.current = undefined;
        const steerParts =
          steerInput && stripSessionReferenceParts(steerInput.parts);
        return {
          parts: stripSessionReferenceParts(query),
          steerInput:
            steerInput &&
            steerParts !== undefined &&
            steerParts !== steerInput.parts
              ? { ...steerInput, parts: normalizePartList(steerParts) }
              : steerInput,
        };
      }
      const sessionId = config.getSessionId();
      const continuation =
        type === SendMessageType.ToolResult || type === SendMessageType.Steer;
      const owner = ownerRef.current;
      if (
        !continuation ||
        owner?.promptId !== promptId ||
        owner?.sessionId !== sessionId
      ) {
        await close();
        if (signal.aborted) return { parts: query, steerInput };
        ownerRef.current = {
          sessionId,
          promptId,
          scope: new SessionReferenceScope(
            config,
            promptId,
            () => ownerRef.current?.promptId === promptId && !cancelled.current,
          ),
        };
      }
      const currentOwner = ownerRef.current!;
      const scope = currentOwner.scope;
      const previous = lastPromptRef.current;
      const retrying =
        previous?.sessionId === sessionId &&
        (type === SendMessageType.Retry ||
          (continuation && previous.promptId === promptId));
      const prepared = await scope.prepare(
        query,
        retrying ? previous.ids : undefined,
      );
      if (signal.aborted || ownerRef.current !== currentOwner) {
        return { parts: query, steerInput };
      }
      const retry = { sessionId, promptId, ids: scope.getAuthorizedIds() };
      if (type !== SendMessageType.Goal) lastPromptRef.current = retry;

      const accept = (preparedInput: typeof prepared) => {
        preparedInput?.accept();
        retry.ids = scope.getAuthorizedIds();
      };
      return {
        parts: prepared?.parts ?? query,
        onPromptAdmitted:
          prepared && !steerInput ? () => accept(prepared) : undefined,
        steerInput:
          prepared && steerInput
            ? {
                ...steerInput,
                accept: () => {
                  accept(prepared);
                  steerInput.accept();
                },
              }
            : steerInput,
        getSteerInput:
          getSteerInput &&
          (async (steerSignal: AbortSignal) => {
            const steer = await getSteerInput(steerSignal);
            if (!steer) return undefined;
            const pending = await scope.prepare(steer.parts);
            if (!pending) return steer;
            return {
              ...steer,
              parts: normalizePartList(pending.parts),
              accept: () => {
                accept(pending);
                steer.accept();
              },
            };
          }),
      };
    },
    [config, cancelled, close],
  );

  return { prepare, close };
}
