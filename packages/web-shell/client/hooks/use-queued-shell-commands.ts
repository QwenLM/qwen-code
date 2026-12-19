/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useRef, useState } from 'react';
import type { RefObject } from 'react';

export interface QueuedShellCommand {
  id: number;
  command: string;
}

export interface QueuedShellCommandEditor {
  isShellMode: () => boolean;
  saveCurrentDraftToHistory?: () => void;
  clear?: (options?: { text?: boolean; tags?: boolean }) => void;
  setText: (text: string) => void;
  focus: () => void;
}

export interface UseQueuedShellCommandsReturn {
  queuedCommands: readonly QueuedShellCommand[];
  enqueue: (command: string) => QueuedShellCommand;
  takeAll: () => QueuedShellCommand[];
  dropAll: () => number;
  remove: (id: number) => QueuedShellCommand | undefined;
  getCount: () => number;
}

export function useQueuedShellCommands(): UseQueuedShellCommandsReturn {
  const commandsRef = useRef<QueuedShellCommand[]>([]);
  const nextIdRef = useRef(1);
  const [queuedCommands, setQueuedCommands] = useState<
    readonly QueuedShellCommand[]
  >([]);

  const publish = useCallback(() => {
    setQueuedCommands([...commandsRef.current]);
  }, []);

  const enqueue = useCallback(
    (command: string) => {
      const next: QueuedShellCommand = {
        id: nextIdRef.current++,
        command,
      };
      commandsRef.current = [...commandsRef.current, next];
      publish();
      return next;
    },
    [publish],
  );

  const takeAll = useCallback(() => {
    const next = commandsRef.current;
    if (next.length === 0) return [];
    commandsRef.current = [];
    publish();
    return next;
  }, [publish]);

  const dropAll = useCallback(() => {
    const dropped = commandsRef.current.length;
    if (dropped === 0) return 0;
    commandsRef.current = [];
    publish();
    return dropped;
  }, [publish]);

  const remove = useCallback(
    (id: number) => {
      const index = commandsRef.current.findIndex((item) => item.id === id);
      if (index < 0) return undefined;
      const [removed] = commandsRef.current.splice(index, 1);
      publish();
      return removed;
    },
    [publish],
  );

  const getCount = useCallback(() => commandsRef.current.length, []);

  return {
    queuedCommands,
    enqueue,
    takeAll,
    dropAll,
    remove,
    getCount,
  };
}

export function useEditQueuedShellCommand({
  remove,
  editorRef,
  onBeforeEdit,
}: {
  remove: UseQueuedShellCommandsReturn['remove'];
  editorRef: RefObject<QueuedShellCommandEditor | null>;
  onBeforeEdit: () => void;
}): (id: number) => void {
  return useCallback(
    (id: number) => {
      const editor = editorRef.current;
      if (!editor) return;
      const removed = remove(id);
      if (!removed) return;
      onBeforeEdit();
      editor.saveCurrentDraftToHistory?.();
      editor.clear?.();
      editor.setText(
        editor.isShellMode() ? removed.command : `!${removed.command}`,
      );
      editor.focus();
    },
    [editorRef, onBeforeEdit, remove],
  );
}
