/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useLayoutEffect, useState } from 'react';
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
  useLayoutEffect(() => setCtrl(false), [term, disabled]);

  function send(data: string) {
    if (disabled) return;
    setCtrl(false);
    const hasSelection = term.hasSelection();
    // User input would clear the selection; only suppress it while selected.
    term.input(data, !hasSelection);
    if (!hasSelection) term.focus();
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

  const ctrlToggle = (
    <Button
      variant={ctrl ? 'default' : 'outline'}
      className={`h-[44px] min-w-[44px] px-1 ${ctrl ? 'shrink-0' : ''}`}
      aria-label="Ctrl"
      aria-pressed={ctrl}
      disabled={disabled}
      onClick={() => setCtrl(!ctrl)}
    >
      Ctrl
    </Button>
  );

  return (
    <div
      dir="ltr"
      className="-mx-1 mt-1 flex gap-px"
      onMouseDown={(event) => event.preventDefault()}
    >
      {ctrl ? (
        <>
          {ctrlToggle}
          <div
            key="letters"
            className="grid grid-cols-[repeat(auto-fill,minmax(2.75rem,1fr))] min-w-0 flex-1 gap-px"
          >
            {Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ', (letter, index) =>
              key(letter, String.fromCharCode(index + 1)),
            )}
          </div>
        </>
      ) : (
        <div className="grid min-w-0 flex-1 grid-cols-4 gap-1">
          {ctrlToggle}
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
        </div>
      )}
    </div>
  );
}
