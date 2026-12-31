/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '../../test-utils/render.js';
import { DialogContextBridge } from '../components/MainControls.js';
import { resolveAll } from '../key/contextResolver.js';
import {
  KeyboardContextProvider,
  KeyboardContextRegistry,
  useRegisterKeyboardContext,
} from './KeyboardContextRegistry.js';

function DialogOwner({
  active = true,
  children,
}: {
  active?: boolean;
  children?: React.ReactNode;
}) {
  useRegisterKeyboardContext('Dialog', active);
  return <>{children}</>;
}

function dialogActions(registry: KeyboardContextRegistry) {
  const contexts = registry.getActiveContexts();
  return ['up', 'down', 'enter', 'escape'].map(
    (name) =>
      resolveAll(
        {
          name,
          sequence: '',
          ctrl: false,
          shift: false,
          alt: false,
          cmd: false,
          insertable: false,
        },
        contexts,
      ).find((binding) => binding.context === 'Dialog')?.action,
  );
}

const expected = [
  'dialog:navigate:up',
  'dialog:navigate:down',
  'dialog:confirm',
  'dialog:escape',
];

describe('useRegisterKeyboardContext', () => {
  afterEach(cleanup);

  it('keeps resolving dialog keys across repeated list and nested editor transitions', async () => {
    const registry = new KeyboardContextRegistry();
    const screen = (editing: boolean) => (
      <KeyboardContextProvider registry={registry}>
        <DialogContextBridge>
          <DialogOwner active={!editing}>
            {editing && <DialogOwner />}
          </DialogOwner>
        </DialogContextBridge>
      </KeyboardContextProvider>
    );
    const view = await render(screen(false));
    expect(dialogActions(registry)).toEqual(expected);
    for (let visit = 1; visit <= 3; visit++) {
      view.rerender(screen(true));
      expect(dialogActions(registry), `editor visit ${visit}`).toEqual(
        expected,
      );
      view.rerender(screen(false));
      expect(dialogActions(registry), `return ${visit}`).toEqual(expected);
    }
    view.unmount();
    expect(registry.isActive('Dialog')).toBe(false);
  });

  it('does not release a sibling registration when mounting inactive or toggling off', async () => {
    const registry = new KeyboardContextRegistry();
    const screen = (active?: boolean) => (
      <KeyboardContextProvider registry={registry}>
        <DialogOwner />
        {active !== undefined && <DialogOwner active={active} />}
      </KeyboardContextProvider>
    );
    const view = await render(screen());
    for (const active of [false, true, false, undefined]) {
      view.rerender(screen(active));
      expect(dialogActions(registry)).toEqual(expected);
    }
    view.unmount();
    expect(registry.isActive('Dialog')).toBe(false);
  });
});
