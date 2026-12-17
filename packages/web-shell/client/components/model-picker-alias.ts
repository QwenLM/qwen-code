import { useEffect, useState } from 'react';
import {
  subscribeChannelAliases,
  withChannelAliasSearch,
} from '../utils/model-channel';
import type { ToolbarDropdownItem } from './toolbarDropdown';

export function useChannelAliasRevision() {
  const [, setRevision] = useState(0);
  useEffect(
    () =>
      subscribeChannelAliases(() => setRevision((revision) => revision + 1)),
    [],
  );
}

export function isChannelAliasInput(event: Event) {
  const path = event.composedPath();
  const nodes = path.length > 0 ? path : [event.target as EventTarget | null];
  return nodes.some(
    (node) =>
      typeof Element !== 'undefined' &&
      node instanceof Element &&
      node.closest('[data-channel-input]') !== null,
  );
}

export function withAliasSearchItems<
  T extends ToolbarDropdownItem & { channelKey?: string },
>(items: readonly T[]): T[] {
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
