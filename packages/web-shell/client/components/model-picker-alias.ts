/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import {
  subscribeChannelAliases,
  withChannelAliasSearch,
} from '../utils/model-channel';
import type { ToolbarDropdownItem } from './toolbarDropdown';
import { useModelChannelsEnabled } from '../ModelChannelsEnabledContext';

export function useChannelAliasRevision() {
  const showModelChannels = useModelChannelsEnabled();
  const [, setRevision] = useState(0);
  useEffect(
    () =>
      subscribeChannelAliases(() => setRevision((revision) => revision + 1)),
    [],
  );
  return showModelChannels;
}

let focusedAliasInput: Element | null = null;

export function setFocusedChannelAliasInput(input: Element | null) {
  focusedAliasInput = input;
}

export function unsetFocusedChannelAliasInput(input: Element) {
  if (focusedAliasInput === input) focusedAliasInput = null;
}

export function isChannelAliasInput(event: Event) {
  const path = event.composedPath();
  const nodes = path.length > 0 ? path : [event.target as EventTarget | null];
  if (
    nodes.some(
      (node) =>
        typeof Element !== 'undefined' &&
        node instanceof Element &&
        node.closest('[data-channel-input], [data-channel-alias-save]') !==
          null,
    )
  ) {
    return true;
  }
  return Boolean(
    typeof Element !== 'undefined' &&
      focusedAliasInput instanceof Element &&
      focusedAliasInput.isConnected,
  );
}

export function aliasItems<
  T extends ToolbarDropdownItem & { channelKey?: string },
>(items: readonly T[], enabled: boolean): T[] {
  if (!enabled) return [...items];
  return items.map((item) =>
    item.channelKey
      ? ({
          ...item,
          searchText: withChannelAliasSearch(
            item.searchText ?? '',
            item.channelKey,
          ),
        } as T)
      : item,
  );
}
