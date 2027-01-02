/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo, type ReactNode } from 'react';
import {
  WelcomeHeader,
  type WelcomeHeaderProps,
} from '../components/WelcomeHeader';
import type {
  WelcomeFooterRenderer,
  WelcomeHeaderRenderer,
} from '../customization';
import type { WebShellSlotRegistry } from './slot-registry';
import {
  SlotEntryBoundary,
  useHasSlotEntries,
  useSingleSlotEntry,
} from './WebShellSlotProvider';

export function WelcomeHeaderSlot({
  props,
  legacyRenderer,
  brandOnly = true,
}: {
  props: WelcomeHeaderProps;
  legacyRenderer?: WelcomeHeaderRenderer;
  brandOnly?: boolean;
}) {
  const entry = useSingleSlotEntry('welcome.header');
  const renderFallback = () =>
    legacyRenderer ? (
      <>{legacyRenderer(props)}</>
    ) : (
      <WelcomeHeader {...props} brandOnly={brandOnly} />
    );

  if (!entry) {
    return renderFallback();
  }

  return (
    <SlotEntryBoundary
      slotName="welcome.header"
      entryId={entry.id}
      render={entry.render}
      slotProps={props}
      fallback={renderFallback}
      resetKeys={[entry, props.cwd, props.currentModel, props.currentMode]}
    />
  );
}

export function WelcomeFooterSlot({
  props,
  legacyRenderer,
}: {
  props: WelcomeHeaderProps;
  legacyRenderer?: WelcomeFooterRenderer;
}) {
  const entry = useSingleSlotEntry('welcome.footer');
  const renderFallback = () =>
    legacyRenderer ? <>{legacyRenderer(props)}</> : null;

  if (!entry) {
    return renderFallback();
  }

  return (
    <SlotEntryBoundary
      slotName="welcome.footer"
      entryId={entry.id}
      render={entry.render}
      slotProps={props}
      fallback={renderFallback}
      resetKeys={[entry, props.cwd, props.currentModel, props.currentMode]}
    />
  );
}

export function useWelcomeSlots(
  registry: WebShellSlotRegistry,
  props: WelcomeHeaderProps,
  legacyHeaderRenderer?: WelcomeHeaderRenderer,
  legacyFooterRenderer?: WelcomeFooterRenderer,
): {
  welcomeHeader: ReactNode;
  welcomeFooter: ReactNode;
  hasCustomWelcomeHeader: boolean;
  hasCustomWelcomeFooter: boolean;
} {
  const hasWelcomeHeaderSlot = useHasSlotEntries('welcome.header', registry);
  const hasWelcomeFooterSlot = useHasSlotEntries('welcome.footer', registry);

  const welcomeHeader = useMemo(
    () => (
      <WelcomeHeaderSlot props={props} legacyRenderer={legacyHeaderRenderer} />
    ),
    [legacyHeaderRenderer, props],
  );

  // Preserve `undefined` when neither a host callback nor a footer plugin is
  // registered so layout checks like `Boolean(welcomeFooter)` stay identical.
  const welcomeFooter = useMemo(
    () =>
      legacyFooterRenderer || hasWelcomeFooterSlot ? (
        <WelcomeFooterSlot
          props={props}
          legacyRenderer={legacyFooterRenderer}
        />
      ) : undefined,
    [hasWelcomeFooterSlot, legacyFooterRenderer, props],
  );

  return {
    welcomeHeader,
    welcomeFooter,
    hasCustomWelcomeHeader: Boolean(
      legacyHeaderRenderer || hasWelcomeHeaderSlot,
    ),
    hasCustomWelcomeFooter: Boolean(
      legacyFooterRenderer || hasWelcomeFooterSlot,
    ),
  };
}
