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

export function isChannelAliasInput(target: EventTarget | null) {
  return (
    typeof Element !== 'undefined' &&
    target instanceof Element &&
    target.closest('[data-channel-input]') !== null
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
