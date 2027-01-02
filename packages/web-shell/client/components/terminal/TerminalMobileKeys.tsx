/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useLayoutEffect, useRef, useState } from 'react';
import type { Terminal } from '@xterm/xterm';
import { Button } from '../ui/button';

const arrows = { '←': 'D', '↑': 'A', '↓': 'B', '→': 'C' };

export function TerminalMobileKeys({
  term,
  disabled,
}: {
  term: Terminal;
  disabled: boolean;
}) {
  const [ctrl, setCtrl] = useState(false);
  const ctrlButton = useRef<HTMLButtonElement>(null);
  const lettersRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => setCtrl(false), [term, disabled]);

  function send(data: string) {
    if (disabled) return;
    const hasSelection = term.hasSelection();
    const keepFocus =
      hasSelection &&
      lettersRef.current?.contains(document.activeElement) === true;
    setCtrl(false);
    // User input would clear the selection; only suppress it while selected.
    term.input(data, !hasSelection);
    if (!hasSelection) term.focus();
    else if (keepFocus) ctrlButton.current?.focus();
  }

  function key(label: string, data: string | (() => string)) {
    return (
      <Button
        key={label}
        variant="outline"
        className="h-[44px] min-w-[44px] px-0.5 text-xs"
        disabled={disabled}
        aria-label={ctrl ? `Ctrl+${label}` : label}
        onClick={() => send(typeof data === 'string' ? data : data())}
      >
        {label}
      </Button>
    );
  }

  return (
    <div
      dir="ltr"
      className={`-mx-1 mt-1 ${ctrl ? 'flex gap-px' : 'grid grid-cols-4 gap-1'}`}
      onMouseDown={(event) => event.preventDefault()}
    >
      <Button
        ref={ctrlButton}
        variant={ctrl ? 'default' : 'outline'}
        className="h-[44px] min-w-[44px] px-1"
        aria-label="Ctrl"
        aria-pressed={ctrl}
        disabled={disabled}
        onClick={() => setCtrl(!ctrl)}
      >
        Ctrl
      </Button>
      {ctrl ? (
        <div
          ref={lettersRef}
          className="grid min-w-0 flex-1 grid-cols-[repeat(auto-fill,minmax(44px,1fr))] gap-px"
        >
          {Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ', (letter, index) =>
            key(letter, String.fromCharCode(index + 1)),
          )}
        </div>
      ) : (
        <>
          {key('Ctrl+C', '\x03')}
          {key('Esc', '\x1b')}
          {key('Tab', '\t')}
          {Object.entries(arrows).map(([label, code]) =>
            key(
              label,
              () =>
                `\x1b${term.modes.applicationCursorKeysMode ? 'O' : '['}${code}`,
            ),
          )}
        </>
      )}
    </div>
  );
}
