# Extension Workflows in Managed Agent Packages

[English](2026-12-25-managed-extension-workflows.md) | [简体中文](2026-12-25-managed-extension-workflows.zh-CN.md)

Status: step 1 implemented; steps 2 and 3 are proposals and are not scheduled.
Date: 2026-12-25. Issue: #22290.

## Problem

An extension can ship workflow scripts, either in `workflows/` or in the paths
its manifest declares in `workflows`. The ordinary CLI and `qwen serve` register
them as `<extension>:<workflow>`. The Managed package compiler refuses the whole
package instead, so its Skills, MCP servers and Hooks cannot be used either.

## Current state

- `compileManagedExtensionPackage` rejects a non-empty `workflows` field in every
  supported manifest format, and rejects any file below `workflows/`.
- A package that a Session cannot fully use already has a reporting path:
  `degradedComponents` lists the components that the Runtime did not activate
  ([content degradation](2026-11-20-managed-extension-content-degradation.md)).
- Hosted Sessions already have a workflow child Runtime
  ([workflow child Runtime](2026-10-10-managed-workflow-child-runtime.md)). It
  runs an inline script whose agents have no tools, and only in Sessions without
  public children. It cannot run a script from an extension package.

## Goals and scope

Step 1, implemented here:

1. A package with workflows imports, and its other components work as usual.
2. The user is told that the workflows do not run, both before installing the
   package and after a Session has applied it.
3. Packages without workflows produce exactly the same bytes as before.

Out of scope: running extension workflows, `channels`, `lspServers`, `executor`
and `outputStyles`. The last four are still refused.

## Solution

### Detecting workflows

A package has workflows when its manifest declares them or, if the field is
absent, when a `.js` file lies directly in `workflows/`. These are the places
the ordinary CLI reads. The scripts are neither parsed nor executed.

The compiler then adds `workflows` to the manifest's `components` and sets
`workflows: true` in the contributions. Both are absent for other packages.
The scripts stay in the archive like any other file.

### Reporting

- **Before installing:** the inspection returns the manifest, whose `components`
  include `workflows`. The Web Shell shows a sentence below the component list
  that says workflows in this package do not run.
- **After applying:** the Runtime adds `workflows` to the package's
  `degradedComponents`, and the management snapshot returns it. The canonical
  order is `agents`, `mcp`, `hooks`, `workflows`.

A child Session that receives only the MCP servers of a package does not report
its workflows, as it does not report the other omitted components.

## Design decisions

- **D1: accept the package instead of refusing it.** The refusal costs the user
  every other component of the package. The report keeps the gap visible.
- **D2: a mark instead of a list of workflows.** Nothing reads names or
  descriptions as long as workflows do not run. Parsing the scripts would also
  add a way for one bad script to block or hide the rest of the package. The
  inspection already lists the files.
- **D3: the Runtime reports the component.** Whether a component is active
  depends on the Runtime, so it stays the only producer of `degradedComponents`.
- **D4: omit the mark when it does not apply.** A Runtime that restarts compares
  the compiled contributions with its stored receipt byte for byte. A new empty
  key would fail every existing Session with `Prepared extension package
drifted.`

## Compatibility and rollout

- `schemaVersion` and `compilerVersion` stay at 1. Every package that was
  published before compiles to the same manifest and contributions.
- An older control plane refuses to publish a manifest with the unknown
  component. An older Worker refuses to compile such a package, so applying it
  to a Session fails. Upgrade the control plane, the Harness and all Workers,
  including External Workers, before importing a package with workflows.
- After a rollback, Sessions that applied such a package cannot load it.
- The effective bundle must fit in 64 KiB. A Runtime with process support can
  report at most `agents` and `workflows`, which is shorter than the existing
  worst case of `agents`, `mcp` and `hooks`. A Runtime without process support
  can report all four, but then has no effective MCP servers and stays below
  the limit.

## Later steps

### Step 2: run a workflow by name

- The caller names `<extension>:<workflow>`; the script comes from the pinned
  package, never from the request.
- The script must run in its own process first. Today it runs in the Harness
  process, and a script that loops after its first `await` stops that process:
  neither the wall-clock limit nor the synchronous limit of the sandbox fires.
- Agents have no tools, as in today's workflow child Runtime.
- The contributions need the script identity. That changes the mark from this
  step, so the receipt comparison must accept Sessions that were prepared with
  the mark only.

### Step 3: tools for workflow agents

This needs its own design for permissions, approvals and recovery. Whether it is
needed depends on the workflows that users want to run.

## Validation

- Compiler: a package with a declared path, with the default directory, and in
  each supported manifest format; a package with only non-script files in
  `workflows/`; an unchanged result for a package without workflows; the refusal
  of the other unsupported fields.
- Prepared archive: compiling it again returns the same result.
- Runtime: the report with and without process support, an identical exact
  re-prepare, and no report in an MCP-only child.
- Bundle parser and Java snapshot: acceptance, order, and refusal of unknown
  values.
- API contract: the package manifest and the snapshot with `workflows`.
- Web Shell: the sentence appears in the import preview and in the package
  details, and only for packages with workflows.

## Acceptance criteria

1. A package with Skills, MCP servers, Hooks and workflows imports and applies,
   and every component except the workflows works.
2. The inspection lists `workflows`, and the snapshot of the Session reports it
   as degraded.
3. The compiled result of a package without workflows is unchanged.
4. A package that declares `channels`, `lspServers`, `executor` or
   `outputStyles` is still refused.
