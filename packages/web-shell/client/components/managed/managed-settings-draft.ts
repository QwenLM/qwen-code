import { createContext } from 'react';

export interface ManagedSettingsDraft {
  dirty: boolean;
  setDirty: (dirty: boolean) => void;
  setSaving?: (saving: boolean) => void;
  guardNavigation: (action: () => void) => void;
}

export const ManagedSettingsDraftContext = createContext<
  ManagedSettingsDraft | undefined
>(undefined);
