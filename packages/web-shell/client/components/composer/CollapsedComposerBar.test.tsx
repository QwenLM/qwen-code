// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CollapsedComposerBar,
  useCollapsedComposerVoice,
  useCollapsedDictation,
} from './CollapsedComposerBar';
import type { UseComposerCoreReturn } from '../../hooks/useComposerCore';
import appStyles from '../../App.module.css';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  document.body.replaceChildren();
});

describe('useCollapsedComposerVoice & CollapsedComposerBar', () => {
  it('enforces liveVoiceSlot > liveVoicePageSlot > collapsedLiveSlot precedence and updates livePortalVariant + hasExtras', () => {
    const sidebarSlot = document.createElement('div');
    const pageSlot = document.createElement('div');
    document.body.append(sidebarSlot, pageSlot);

    let latest!: ReturnType<typeof useCollapsedComposerVoice>;
    const onTranscriptInserted = vi.fn();

    function Harness({
      collapsed,
      liveVoiceSlot,
      liveVoicePageSlot,
    }: {
      collapsed: boolean;
      liveVoiceSlot: HTMLDivElement | null;
      liveVoicePageSlot: HTMLDivElement | null;
    }) {
      const state = useCollapsedComposerVoice({
        effectiveComposerCollapsed: collapsed,
        liveVoiceSlot,
        liveVoicePageSlot,
        onTranscriptInserted,
      });
      latest = state;
      return collapsed ? (
        <CollapsedComposerBar
          expandLabel="Show input"
          running={false}
          hasDraft={false}
          hasExtras={state.hasExtras}
          voiceActive={state.voiceActive}
          liveActive={state.liveActive}
          onExpand={onTranscriptInserted}
          onLiveSlotChange={state.setCollapsedLiveSlot}
          onVoiceSlotChange={state.setCollapsedVoiceSlot}
        />
      ) : null;
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    const renderHarness = (props: {
      collapsed: boolean;
      liveVoiceSlot: HTMLDivElement | null;
      liveVoicePageSlot: HTMLDivElement | null;
    }) => {
      act(() => root.render(<Harness {...props} />));
    };

    renderHarness({
      collapsed: true,
      liveVoiceSlot: null,
      liveVoicePageSlot: null,
    });
    const collapsedLiveSlot = container.querySelector<HTMLDivElement>(
      '[data-web-shell-collapsed-live-slot]',
    )!;
    const collapsedVoiceSlot = container.querySelector<HTMLDivElement>(
      '[data-web-shell-collapsed-voice-slot]',
    )!;
    expect(latest.liveVoicePortalContainer).toBe(collapsedLiveSlot);
    expect(latest.composerBridge.livePortalVariant).toBe('collapsed');
    expect(latest.composerBridge.voicePortalContainer).toBe(collapsedVoiceSlot);
    expect(latest.hasExtras).toBe(false);

    // Only Live available -> collapsed capsule activates when no external slot claims Live.
    act(() => {
      latest.composerBridge.onStateChange?.({
        voiceAvailable: false,
        voiceActive: false,
        liveAvailable: true,
        liveActive: true,
      });
    });
    expect(latest.hasExtras).toBe(true);
    expect(latest.liveActive).toBe(true);

    // Live page slot takes precedence over collapsed slot and switches variant to sidebar.
    renderHarness({
      collapsed: true,
      liveVoiceSlot: null,
      liveVoicePageSlot: pageSlot,
    });
    expect(latest.liveVoicePortalContainer).toBe(pageSlot);
    expect(latest.composerBridge.livePortalVariant).toBe('sidebar');
    expect(latest.hasExtras).toBe(false);
    expect(latest.liveActive).toBe(false);

    // Sidebar slot takes precedence over Live page slot and collapsed slot.
    renderHarness({
      collapsed: true,
      liveVoiceSlot: sidebarSlot,
      liveVoicePageSlot: pageSlot,
    });
    expect(latest.liveVoicePortalContainer).toBe(sidebarSlot);
    expect(latest.composerBridge.livePortalVariant).toBe('sidebar');
    expect(latest.hasExtras).toBe(false);

    // Expanding clears collapsed portal targets cleanly.
    renderHarness({
      collapsed: false,
      liveVoiceSlot: null,
      liveVoicePageSlot: null,
    });
    expect(latest.liveVoicePortalContainer).toBeNull();
    expect(latest.composerBridge.voicePortalContainer).toBeNull();
    expect(latest.hasExtras).toBe(false);
  });

  it('renders PenLineIcon inside the collapsed expand button', () => {
    const onExpand = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <CollapsedComposerBar
          expandLabel="Show input"
          running={false}
          hasDraft={false}
          hasExtras={false}
          voiceActive={false}
          liveActive={false}
          onExpand={onExpand}
          onLiveSlotChange={() => {}}
          onVoiceSlotChange={() => {}}
        />,
      );
    });

    const expandButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-collapsed-composer-expand]',
    );
    expect(expandButton).not.toBeNull();
    const icon = expandButton?.querySelector('svg');
    expect(icon).not.toBeNull();
    expect(icon?.classList.contains('lucide-pen-line')).toBe(true);
    expect(icon?.classList.contains(appStyles.collapsedComposerIcon)).toBe(
      true,
    );
    expect(icon?.getAttribute('aria-hidden')).toBe('true');

    act(() => {
      expandButton?.click();
    });
    expect(onExpand).toHaveBeenCalledTimes(1);
  });
});

describe('useCollapsedDictation gates and append behavior', () => {
  const slot = document.createElement('div');

  function buildCollapsedDictation(
    overrides: {
      draft?: string;
      ordinaryMode?: boolean;
      shellMode?: boolean;
      hasAttachments?: boolean;
      mobileValue?: string;
      hasContent?: boolean;
      hasInput?: boolean;
      submitBlocked?: boolean;
      submitPreparing?: boolean;
    } = {},
  ) {
    const draft = overrides.draft ?? '';
    const setText = vi.fn();
    const submit = vi.fn();
    const submitText = vi.fn();
    const onTranscriptInserted = vi.fn();
    const onInsertVoice = vi.fn();
    const core = {
      shellMode: overrides.shellMode ?? false,
      hasAttachments: overrides.hasAttachments ?? false,
      hasContent: overrides.hasContent ?? false,
      mobileComposer: { value: overrides.mobileValue ?? '' },
      getText: () => draft,
      setText,
      submit,
      hasInput: () => overrides.hasInput ?? false,
      submitBlocked: overrides.submitBlocked ?? false,
      submitPreparing: overrides.submitPreparing ?? false,
      submitText,
    } as unknown as UseComposerCoreReturn;
    const bridge = {
      voicePortalContainer: slot,
      onTranscriptInserted,
      onInsertVoice,
      onSendCollapsedVoiceTranscript: vi.fn(),
    } as never;
    let result!: ReturnType<typeof useCollapsedDictation>;
    function Harness() {
      result = useCollapsedDictation(
        core,
        bridge,
        { voicePortalContainer: slot, onTranscriptInserted },
        overrides.ordinaryMode ?? true,
      );
      return null;
    }
    const container = document.createElement('div');
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() => root.render(<Harness />));
    return {
      result,
      setText,
      submit,
      submitText,
      onTranscriptInserted,
      onInsertVoice,
    };
  }

  it('only offers collapsed Send for an empty ordinary prompt', () => {
    const baseline = buildCollapsedDictation();
    expect(baseline.result.onCollapsedVoiceSend).toBe(baseline.submitText);
    expect(baseline.result.onCollapsedVoiceSendTranscript).toBeTypeOf(
      'function',
    );
    for (const overrides of [
      { ordinaryMode: false },
      { shellMode: true },
      { hasAttachments: true },
      { mobileValue: '   ' },
      { hasContent: true },
    ]) {
      const { result } = buildCollapsedDictation(overrides);
      expect(result.onCollapsedVoiceSend).toBe(undefined);
      expect(result.onCollapsedVoiceSendTranscript).toBe(undefined);
    }
  });

  it('routes command-prefix final transcripts to review instead of submitting', () => {
    for (const text of ['!pwd', '　！pwd', '/clear']) {
      const { result, setText, submit, onTranscriptInserted } =
        buildCollapsedDictation();
      result.onCollapsedVoiceSendTranscript?.(text);
      expect(setText).toHaveBeenCalledWith(`${text} `);
      expect(submit).not.toHaveBeenCalled();
      expect(onTranscriptInserted).toHaveBeenCalledOnce();
    }
    const normal = buildCollapsedDictation();
    normal.result.onCollapsedVoiceSendTranscript?.('hello');
    expect(normal.setText).toHaveBeenCalledWith('hello ');
    expect(normal.submit).toHaveBeenCalledOnce();
    expect(normal.onTranscriptInserted).not.toHaveBeenCalled();
  });

  it('appends without replacing a hidden selection or focusing', () => {
    const { result, setText, onTranscriptInserted, onInsertVoice } =
      buildCollapsedDictation({
        draft: 'draft text',
        mobileValue: 'draft text',
      });
    result.onInsertVoice('again', { focus: false });
    expect(setText).toHaveBeenCalledWith('draft text again ');
    expect(onTranscriptInserted).toHaveBeenCalledOnce();
    expect(onInsertVoice).not.toHaveBeenCalled();
  });
});
