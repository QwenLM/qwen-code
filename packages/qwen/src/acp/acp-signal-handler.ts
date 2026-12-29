/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const ACP_SHUTDOWN_SIGNALS = ['SIGTERM', 'SIGINT'] as const;
export type AcpShutdownSignal = (typeof ACP_SHUTDOWN_SIGNALS)[number];

type SignalListener = NodeJS.SignalsListener;

export interface SignalListenerSnapshot {
  readonly SIGTERM: ReadonlySet<SignalListener>;
  readonly SIGINT: ReadonlySet<SignalListener>;
}

export interface ProcessSignalTarget {
  listeners(signal: NodeJS.Signals): SignalListener[];
  on(signal: NodeJS.Signals, listener: SignalListener): unknown;
  off(signal: NodeJS.Signals, listener: SignalListener): unknown;
  exit(code?: number): unknown;
}

export interface InstallAcpSignalHandlersOptions {
  readonly before: SignalListenerSnapshot;
  readonly exitCli: (exitCode?: number) => Promise<void>;
  readonly proc?: ProcessSignalTarget;
}

export function snapshotSignalListeners(
  proc: Pick<ProcessSignalTarget, 'listeners'> = process,
): SignalListenerSnapshot {
  return {
    SIGTERM: new Set(proc.listeners('SIGTERM')),
    SIGINT: new Set(proc.listeners('SIGINT')),
  };
}

/**
 * Replaces the harness's default SIGTERM/SIGINT listeners (which exit 143/130
 * and report SIGTERM as a confirmed crash) with a single-flight clean exit(0)
 * through `exitCli`, while preserving earlier listeners such as `signal-exit`.
 */
export function installAcpSignalHandlers({
  before,
  exitCli,
  proc = process,
}: InstallAcpSignalHandlersOptions): () => void {
  let shuttingDown = false;
  const onShutdownSignal = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void exitCli(0).catch(() => {
      proc.exit(1);
    });
  };

  const replaced: Array<{
    signal: AcpShutdownSignal;
    harnessListener: SignalListener | undefined;
  }> = [];

  for (const signal of ACP_SHUTDOWN_SIGNALS) {
    const added = proc
      .listeners(signal)
      .filter((listener) => !before[signal].has(listener));
    const harnessListener = added.at(-1);
    // Register before removing so the listener count never drops to zero
    // (required on Bun, where removing the last listener resets kernel
    // signal disposition).
    proc.on(signal, onShutdownSignal);
    if (harnessListener) {
      proc.off(signal, harnessListener);
    }
    replaced.push({ signal, harnessListener });
  }

  return () => {
    for (const { signal, harnessListener } of replaced) {
      if (harnessListener) proc.on(signal, harnessListener);
      proc.off(signal, onShutdownSignal);
    }
  };
}
