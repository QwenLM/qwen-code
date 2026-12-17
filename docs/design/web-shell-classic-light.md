# Embedded Web Shell classic light palette

[English](web-shell-classic-light.md) | [简体中文](web-shell-classic-light.zh-CN.md)

## Scope and decision

The gray light canvas clashes with white hosts. `WebShell` and `ManagedAgentWebShell` (including `renderManagedAgentWebShell`) accept `lightThemeVariant?: 'default' | 'classic'`. Only classic light overrides the tokens changed by #20883 and #20911. The variant belongs to the host instance, not the persisted theme. No new setting, callback, standalone default or dark palette change.

## Implementation and acceptance

Share the palette in `App.module.css` across the shell and shadow panels. Keep dialog overrides from masking the portal palette and refresh managed navigation slots on variant changes. Verify white canvas, original text, secondary tool cards and no editor shadow. Switching to dark and back must restore classic; reverting to default must restore gray without affecting adjacent instances.
