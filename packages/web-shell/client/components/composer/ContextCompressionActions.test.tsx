// @vitest-environment jsdom
import { act, useRef, useState, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type {
  CompressOutcome,
  ContextCompressionControls,
} from '../../hooks/useContextUsageControls';
import {
  ContextCompressionActions,
  MAX_COMPRESS_INSTRUCTIONS_CHARS,
} from './ContextCompressionActions';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(async () => {
  await act(async () => roots.splice(0).forEach((root) => root.unmount()));
  document.body.replaceChildren();
});

type ActionsHostProps = Omit<
  ComponentProps<typeof ContextCompressionActions>,
  | 'instructions'
  | 'onInstructionsChange'
  | 'getLatestInstructions'
  | 'instructionsOpen'
  | 'onInstructionsOpenChange'
>;

function ActionsHost(props: ActionsHostProps) {
  const [instructions, setInstructions] = useState('');
  const [instructionsOpen, setInstructionsOpen] = useState(false);
  const latestInstructions = useRef(instructions);
  latestInstructions.current = instructions;
  return (
    <ContextCompressionActions
      {...props}
      instructions={instructions}
      onInstructionsChange={setInstructions}
      getLatestInstructions={() => latestInstructions.current}
      instructionsOpen={instructionsOpen}
      onInstructionsOpenChange={setInstructionsOpen}
    />
  );
}

async function mount({
  canCompress = true,
  compressing = false,
  canFastCompress = false,
  supportsCustomInstructions = false,
  onOpenDetails,
  onShowSnapshot,
  compress = vi.fn().mockResolvedValue('completed'),
  preserveFocus = vi.fn(),
  onRequestPin = vi.fn(),
}: {
  canCompress?: boolean;
  compressing?: boolean;
  canFastCompress?: boolean;
  supportsCustomInstructions?: boolean;
  onOpenDetails?: () => void;
  onShowSnapshot?: () => void;
  compress?: ContextCompressionControls['compress'];
  preserveFocus?: () => void;
  onRequestPin?: () => void;
} = {}) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  let controls: ContextCompressionControls = {
    canCompress,
    compressing,
    canFastCompress,
    supportsCustomInstructions,
    compress,
  };
  const render = () =>
    act(async () => {
      root.render(
        <I18nProvider language="en">
          <ActionsHost
            controls={controls}
            onOpenDetails={onOpenDetails}
            onShowSnapshot={onShowSnapshot}
            preserveFocus={preserveFocus}
            onRequestPin={onRequestPin}
          />
        </I18nProvider>,
      );
    });
  await render();
  return {
    host,
    get controls() {
      return controls;
    },
    compress,
    preserveFocus,
    onRequestPin,
    async update(next: Partial<ContextCompressionControls>) {
      controls = { ...controls, ...next };
      await render();
    },
    button(name: string) {
      return Array.from(host.querySelectorAll('button')).find(
        (b) => b.textContent === name,
      )!;
    },
    get toggle() {
      return host.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
    },
    get textarea() {
      return host.querySelector<HTMLTextAreaElement>(
        'textarea[data-web-shell-context-instructions]',
      );
    },
    async setInstructions(value: string) {
      const textarea = this.textarea!;
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )!.set!;
      await act(async () => {
        setter.call(textarea, value);
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
      });
    },
  };
}

function key(
  node: Element,
  value: string,
  {
    shiftKey = false,
    isComposing = false,
    keyCode,
  }: { shiftKey?: boolean; isComposing?: boolean; keyCode?: number } = {},
) {
  const event = new KeyboardEvent('keydown', {
    key: value,
    shiftKey,
    bubbles: true,
    cancelable: true,
    isComposing,
  });
  if (keyCode !== undefined) {
    Object.defineProperty(event, 'keyCode', { value: keyCode });
  }
  act(() => node.dispatchEvent(event));
  return event;
}

describe('ContextCompressionActions', () => {
  it('renders nothing when no action is available', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ActionsHost />
        </I18nProvider>,
      );
    });
    expect(host.innerHTML).toBe('');
  });

  it('runs the default summarize compression and exposes details and snapshot actions', async () => {
    const onOpenDetails = vi.fn();
    const onShowSnapshot = vi.fn();
    const h = await mount({ onOpenDetails, onShowSnapshot });
    await act(async () => h.button('Compress context').click());
    expect(h.preserveFocus).toHaveBeenCalledOnce();
    expect(h.compress).toHaveBeenCalledExactlyOnceWith();
    await act(async () => h.button('View details').click());
    expect(onOpenDetails).toHaveBeenCalledOnce();
    await act(async () => h.button('View snapshot').click());
    expect(onShowSnapshot).toHaveBeenCalledOnce();
  });

  it('offers fast compression with its associated hint only when supported', async () => {
    const h = await mount({ canFastCompress: false });
    expect(h.host.textContent).not.toContain('Fast compress');
    expect(h.host.textContent).not.toContain('No model call');

    const fast = await mount({ canFastCompress: true });
    expect(fast.host.textContent).toContain(
      'No model call — quickly clears old tool output',
    );
    const fastButton = fast.button('Fast compress') as HTMLButtonElement;
    const describedBy = fastButton.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)?.textContent).toContain(
      'No model call — quickly clears old tool output',
    );
    expect(fastButton.disabled).toBe(false);
    await act(async () => fastButton.click());
    expect(fast.preserveFocus).toHaveBeenCalledOnce();
    expect(fast.compress).toHaveBeenCalledExactlyOnceWith({ mode: 'fast' });
  });

  it('expands the focus instructions form, pins the card and focuses the textarea', async () => {
    const h = await mount({ supportsCustomInstructions: true });
    expect(h.textarea).toBeNull();
    const toggle = h.toggle;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.hasAttribute('aria-controls')).toBe(false);
    expect(toggle.textContent).toBe('+ Add focus instructions (optional)');
    await act(async () => toggle.click());
    expect(h.onRequestPin).toHaveBeenCalledOnce();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.textContent).toBe('Hide focus instructions');
    const controlsId = toggle.getAttribute('aria-controls');
    expect(controlsId).toBeTruthy();
    expect(document.getElementById(controlsId!)?.contains(h.textarea)).toBe(
      true,
    );
    expect(h.textarea).not.toBeNull();
    expect(document.activeElement).toBe(h.textarea);
    const describedBy = h.textarea!.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)?.textContent).toContain(
      'Enter to compress · Shift+Enter for a new line',
    );
  });

  it('shows the counter near the limit and caps input at 2000 characters', async () => {
    const h = await mount({ supportsCustomInstructions: true });
    await act(async () => h.toggle.click());
    await h.setInstructions('a'.repeat(1500));
    expect(h.host.textContent).not.toContain('1500 / 2000');
    await h.setInstructions('a'.repeat(1600));
    expect(h.host.textContent).toContain('1600 / 2000');
    await h.setInstructions('a'.repeat(MAX_COMPRESS_INSTRUCTIONS_CHARS + 40));
    expect(h.textarea!.value).toHaveLength(MAX_COMPRESS_INSTRUCTIONS_CHARS);
    expect(h.host.textContent).toContain('2000 / 2000');
    expect(h.host.textContent).toContain('Reached the 2000-character limit.');
    expect(h.host.querySelector('[data-at-limit="true"]')?.textContent).toBe(
      '2000 / 2000',
    );
  });

  it.each(['completed', 'compressed', 'noop'] as const)(
    'submits custom instructions with Enter, ignores IME composition, and collapses on %s',
    async (outcome) => {
      const deferred = Promise.withResolvers<CompressOutcome>();
      const compress = vi.fn().mockReturnValue(deferred.promise);
      const h = await mount({ supportsCustomInstructions: true, compress });
      await act(async () => h.toggle.click());
      await h.setInstructions('  Keep the latest diff  ');
      const submit = h.button(
        'Compress with instructions',
      ) as HTMLButtonElement;
      expect(submit.disabled).toBe(false);

      const shiftEnter = key(h.textarea!, 'Enter', { shiftKey: true });
      expect(shiftEnter.defaultPrevented).toBe(false);
      expect(compress).not.toHaveBeenCalled();

      const imeEvent = new KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(imeEvent, 'isComposing', { value: true });
      act(() => h.textarea!.dispatchEvent(imeEvent));
      expect(imeEvent.defaultPrevented).toBe(false);
      expect(compress).not.toHaveBeenCalled();

      act(() =>
        h.textarea!.dispatchEvent(
          new CompositionEvent('compositionstart', { bubbles: true }),
        ),
      );
      const composingEnter = key(h.textarea!, 'Enter');
      expect(composingEnter.defaultPrevented).toBe(false);
      expect(compress).not.toHaveBeenCalled();
      act(() =>
        h.textarea!.dispatchEvent(
          new CompositionEvent('compositionend', { bubbles: true }),
        ),
      );

      const enter = key(h.textarea!, 'Enter');
      expect(enter.defaultPrevented).toBe(true);
      expect(compress).toHaveBeenCalledExactlyOnceWith({
        mode: 'summarize',
        instructions: 'Keep the latest diff',
      });
      expect(document.activeElement).toBe(h.textarea);

      await act(async () => {
        deferred.resolve(outcome);
        await deferred.promise;
      });
      expect(h.textarea).toBeNull();
      expect(h.toggle.getAttribute('aria-expanded')).toBe('false');
      expect(document.activeElement).toBe(h.toggle);

      await act(async () => h.toggle.click());
      expect(h.textarea!.value).toBe('');
      expect(
        (h.button('Compress with instructions') as HTMLButtonElement).disabled,
      ).toBe(true);
    },
  );

  it('ignores an Enter keydown with legacy keyCode 229 after composition', async () => {
    const compress = vi.fn().mockResolvedValue('completed');
    const h = await mount({ supportsCustomInstructions: true, compress });
    await act(async () => h.toggle.click());
    await h.setInstructions('composing');
    const event = key(h.textarea!, 'Enter', { keyCode: 229 });
    expect(event.defaultPrevented).toBe(false);
    expect(compress).not.toHaveBeenCalled();
  });

  it('keeps edits typed while compression is pending and does not collapse', async () => {
    const deferred = Promise.withResolvers<CompressOutcome>();
    const compress = vi.fn().mockReturnValue(deferred.promise);
    const h = await mount({ supportsCustomInstructions: true, compress });
    await act(async () => h.toggle.click());
    await h.setInstructions('keep the API notes');
    key(h.textarea!, 'Enter');
    expect(compress).toHaveBeenCalledExactlyOnceWith({
      mode: 'summarize',
      instructions: 'keep the API notes',
    });
    await h.setInstructions('keep the API notes AND the migration steps');
    await act(async () => {
      deferred.resolve('completed');
      await deferred.promise;
    });
    expect(h.textarea).not.toBeNull();
    expect(h.textarea!.value).toBe(
      'keep the API notes AND the migration steps',
    );
    expect(h.toggle.getAttribute('aria-expanded')).toBe('true');
    expect(
      (h.button('Compress with instructions') as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it('ignores a repeated Enter while a submit is pending and keeps the button disabled', async () => {
    const deferred = Promise.withResolvers<CompressOutcome>();
    const compress = vi.fn().mockReturnValue(deferred.promise);
    const h = await mount({ supportsCustomInstructions: true, compress });
    await act(async () => h.toggle.click());
    await h.setInstructions('keep the API notes');
    key(h.textarea!, 'Enter');
    expect(
      (h.button('Compress with instructions') as HTMLButtonElement).disabled,
    ).toBe(true);
    key(h.textarea!, 'Enter');
    expect(compress).toHaveBeenCalledExactlyOnceWith({
      mode: 'summarize',
      instructions: 'keep the API notes',
    });
    await act(async () => {
      deferred.resolve('completed');
      await deferred.promise;
    });
  });

  it('submits through the button click path and re-enables it after a failure', async () => {
    const deferred = Promise.withResolvers<CompressOutcome>();
    const compress = vi.fn().mockReturnValue(deferred.promise);
    const h = await mount({ supportsCustomInstructions: true, compress });
    await act(async () => h.toggle.click());
    await h.setInstructions('keep the API notes');
    await act(async () =>
      (h.button('Compress with instructions') as HTMLButtonElement).click(),
    );
    expect(compress).toHaveBeenCalledExactlyOnceWith({
      mode: 'summarize',
      instructions: 'keep the API notes',
    });
    expect(
      (h.button('Compress with instructions') as HTMLButtonElement).disabled,
    ).toBe(true);
    await act(async () => {
      deferred.resolve('failed');
      await deferred.promise;
    });
    expect(
      (h.button('Compress with instructions') as HTMLButtonElement).disabled,
    ).toBe(false);
    expect(h.textarea!.value).toBe('keep the API notes');
  });

  it.each([
    'failed',
    'cancelled',
    'refreshFailed',
    'interrupted',
    'skipped',
  ] as const)(
    'keeps the instructions open and intact when compression settles %s',
    async (outcome) => {
      const deferred = Promise.withResolvers<CompressOutcome>();
      const compress = vi.fn().mockReturnValue(deferred.promise);
      const h = await mount({ supportsCustomInstructions: true, compress });
      await act(async () => h.toggle.click());
      await h.setInstructions('keep the API notes');
      key(h.textarea!, 'Enter');
      await act(async () => {
        deferred.resolve(outcome);
        await deferred.promise;
      });
      expect(h.textarea).not.toBeNull();
      expect(h.textarea!.value).toBe('keep the API notes');
      expect(h.toggle.getAttribute('aria-expanded')).toBe('true');
      expect(
        (h.button('Compress with instructions') as HTMLButtonElement).disabled,
      ).toBe(false);
    },
  );

  it('keeps the open instructions intact when compress rejects', async () => {
    const deferred = Promise.withResolvers<CompressOutcome>();
    const compress = vi.fn().mockReturnValue(deferred.promise);
    const h = await mount({ supportsCustomInstructions: true, compress });
    await act(async () => h.toggle.click());
    await h.setInstructions('keep the API notes');
    key(h.textarea!, 'Enter');
    await act(async () => {
      deferred.reject(new Error('network failed'));
      await deferred.promise.catch(() => undefined);
    });
    expect(h.textarea).not.toBeNull();
    expect(h.textarea!.value).toBe('keep the API notes');
    expect(h.toggle.getAttribute('aria-expanded')).toBe('true');
    expect(
      (h.button('Compress with instructions') as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it('disables submitting empty instructions and keeps the form open on dismiss', async () => {
    const h = await mount({ supportsCustomInstructions: true });
    await act(async () => h.toggle.click());
    await h.setInstructions('   ');
    const submit = h.button('Compress with instructions') as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    key(h.textarea!, 'Enter');
    expect(h.compress).not.toHaveBeenCalled();
    await act(async () => submit.click());
    expect(h.compress).not.toHaveBeenCalled();
    await act(async () => h.toggle.click());
    expect(h.textarea).toBeNull();
  });

  it('ignores Enter while compression is unavailable and only pins on expand', async () => {
    const h = await mount({ supportsCustomInstructions: true });
    await act(async () => h.toggle.click());
    await h.setInstructions('keep the API notes');
    await h.update({ canCompress: false });
    expect(h.controls.canCompress).toBe(false);
    key(h.textarea!, 'Enter');
    expect(h.compress).not.toHaveBeenCalled();
    expect(h.textarea).not.toBeNull();
    await act(async () => h.toggle.click());
    expect(h.onRequestPin).toHaveBeenCalledOnce();
    expect(h.textarea).toBeNull();
  });

  it('keeps the draft when the toggle collapses and reopens the form', async () => {
    const h = await mount({ supportsCustomInstructions: true });
    await act(async () => h.toggle.click());
    await h.setInstructions('keep the API notes');
    await act(async () => h.toggle.click());
    expect(h.onRequestPin).toHaveBeenCalledOnce();
    expect(h.textarea).toBeNull();
    await act(async () => h.toggle.click());
    expect(h.textarea!.value).toBe('keep the API notes');
  });

  it('clears and collapses the form when compress resolves without an outcome', async () => {
    const compress = vi.fn().mockResolvedValue(undefined);
    const h = await mount({ supportsCustomInstructions: true, compress });
    await act(async () => h.toggle.click());
    await h.setInstructions('keep the API notes');
    key(h.textarea!, 'Enter');
    await act(async () => {});
    expect(compress).toHaveBeenCalledOnce();
    expect(h.textarea).toBeNull();
    expect(h.toggle.getAttribute('aria-expanded')).toBe('false');
  });

  it('leaves focus on another card action when a pending submit succeeds', async () => {
    const deferred = Promise.withResolvers<CompressOutcome>();
    const compress = vi.fn().mockReturnValue(deferred.promise);
    const h = await mount({
      supportsCustomInstructions: true,
      compress,
      onOpenDetails: vi.fn(),
    });
    await act(async () => h.toggle.click());
    await h.setInstructions('keep the API notes');
    key(h.textarea!, 'Enter');
    const details = h.button('View details');
    await act(async () => details.focus());
    await act(async () => {
      deferred.resolve('completed');
      await deferred.promise;
    });
    expect(document.activeElement).toBe(details);
  });

  it('disables the instructions toggle while compression is unavailable', async () => {
    const h = await mount({
      supportsCustomInstructions: true,
      canCompress: false,
    });
    expect(h.toggle.disabled).toBe(true);
  });

  it('keeps an open form collapsible after compression becomes unavailable', async () => {
    const h = await mount({ supportsCustomInstructions: true });
    await act(async () => h.toggle.click());
    await h.update({ canCompress: false });
    expect(h.toggle.disabled).toBe(false);
    await act(async () => h.toggle.click());
    expect(h.textarea).toBeNull();
  });

  it('hides the custom instructions affordance for managed/custom backends', async () => {
    const h = await mount({ supportsCustomInstructions: false });
    expect(h.host.querySelector('button[aria-expanded]')).toBeNull();
  });
});
