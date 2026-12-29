/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createContext, useContext } from 'react';

export const ModelChannelsEnabledContext = createContext(false);

export function useModelChannelsEnabled() {
  return useContext(ModelChannelsEnabledContext);
}
