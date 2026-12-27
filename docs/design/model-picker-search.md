# Search in the terminal model picker

[English](model-picker-search.md) | [简体中文](model-picker-search.zh-CN.md)

## Interaction

Long catalogs require manual scrolling in both terminal renderers. In `/model`, press `/` to search. This keeps numeric selection and j/k navigation available outside search. During search these keys enter text. Up and Down navigate matches, Enter selects, and Esc returns to the list. Esc in the list closes the picker.

## Implementation and verification

Ink's `ModelDialog.tsx` and OpenTUI's `dialogs-model.tsx` share a search hook. Apply a case-insensitive substring test to the full ID, label and displayed provider (auth type) after availability checks. Preserve row order and selection keys. Use the existing spacer for the query and result count. No fuzzy ranking or command parsing changes.

Verify both renderers with a digit in an ID, a display name, a provider shared by multiple entries and a query with zero matches. Confirm Enter cannot commit a hidden row, editing restores matches and arrow selection switches to the displayed model.
