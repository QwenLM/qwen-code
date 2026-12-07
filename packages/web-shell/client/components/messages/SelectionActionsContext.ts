import { createContext } from 'react';

export const SelectionActionsContext = createContext<{
  explain?: (text: string) => void;
  explainWithoutContext?: (text: string) => void;
  branch?:
    | ((checkpoint: string, text: string) => void)
    | 'assistant.branchSelectionBusy'
    | 'assistant.branchSelectionPending'
    | 'assistant.branchSelectionUnavailable';
}>({});
