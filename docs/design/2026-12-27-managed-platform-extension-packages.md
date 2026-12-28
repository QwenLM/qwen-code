# Platform Hooks and MCP servers in Hosted Sessions

[English](2026-12-27-managed-platform-extension-packages.md) | [简体中文](2026-12-27-managed-platform-extension-packages.zh-CN.md)

Status: proposal. Only the private network switch in [section 3](#3-http-hooks-on-an-internal-network) is implemented. Nothing here has been run on a real deployment yet.

## Problem

A platform that embeds Managed Agent usually attaches its own Hooks and MCP servers to every Session. In a local daemon they come from settings files. A Hosted Session does not read settings files, so the platform needs another way to deliver them.

All four kinds must work: `command` Hooks, `http` Hooks, stdio MCP servers and HTTP MCP servers. They must reach every Session without the caller asking for them, and a caller must not be able to leave them out.

A deployment from the repository's Helm chart cannot do this today:

- The chart offers only the `local-process` Runtime. It runs one server replica on one node, and an upgrade needs every Session with tools closed first.
- On Linux that Runtime needs a writable delegated cgroup v2 to run extension packages or `command` Hooks. Containers get cgroups read-only by default.
- The chart has no value for the Worker manifests, extension packages or tool publication.

## Current state

There are two existing routes.

| Route                                                                    | How a Session gets it                                                                  | Fit                                                                                                                         |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Worker manifests (`QWEN_MANAGED_HOOK_CONFIG`, `QWEN_MANAGED_MCP_CONFIG`) | An AgentDefinition pins an entry. Each entry names one exact tenant and Workspace.     | Poor. Workspaces are created at run time, so the platform cannot list them in advance. `command` Hooks still need a cgroup. |
| [Extension packages](2026-10-24-managed-extension-packages.md)           | Published per Workspace and selected with `extensionPins` when the Session is created. | Good. One package carries all four kinds, has immutable revisions and keeps its credentials in encrypted settings.          |

An external Worker runs extension packages in `developer-process-group` mode, which needs no cgroup ([design](2026-11-22-external-workspace-extension-execution.md)).

Default selection exists for Skills only ([design](2026-11-18-managed-skill-defaults.md)). It is not enough for platform Hooks, for three reasons:

- The catalog accepts only references of kind `skill`.
- The import runs with the caller's permissions. A caller who is not a Workspace operator, or not in `allowed-actors`, gets a Session without the defaults and without an error.
- A caller that sends `extensionPins: []` turns the defaults off.

## Decision

Deliver platform Hooks and MCP servers as extension packages, and run them on external Workers. This takes four changes. Each can ship on its own.

### 1. External Worker in the chart

Add `runtime.mode` with the values `local` (default, today's behavior) and `external`. In `external` mode the chart:

- sets the `external-workspace` provisioner with the provider URL, provider ID and a token from a Secret;
- enables Workspace files and Shell, extension packages, extension execution in `developer-process-group` mode and tool publication;
- creates no Runtime PVC and no node affinity, and allows more than one server replica;
- fails at render time when the provider URL, the publication storage or the package storage is missing.

The deployment still has to supply three things:

- **A provider service.** It implements the existing `provision`, `observe` and `reattach` calls and starts Workers. It stays outside this repository, as decided in the [provider design](2026-10-23-external-runtime-provider.md).
- **Object storage** for tool output.
- **Shared storage for package archives.** With more than one server replica every replica must read the same directory, or the deployment must supply an `ExtensionArchiveStorage` bean.

### 2. Platform packages

Add a deployment-level list of platform packages. Every new Session gets them.

- **Source.** Each entry names a package archive and an exact revision in a read-only directory of the server. An embedding host can supply the same list from its own `ManagedExtensionSource`.
- **Permission.** The import runs as the deployment, not as the caller. Session creation checks today that the caller may select every package in the list, so platform pins need their own check: the pin must match the configured list. The caller's rights are checked for the caller's own pins only. An ordinary user then gets the platform packages without the right to manage extensions.
- **Settings.** Package settings, such as credentials, are stored encrypted per Workspace, and a pin names their revision. The deployment supplies the values from a Secret, and the import saves them in the Workspace before it pins them. A changed value makes a new settings revision, which reaches new Sessions.
- **Selection.** Platform pins are added to whatever the caller selects, including an empty list. They count towards the existing limit of 32 pins. A caller's pin for the same extension ID is refused.
- **Later changes.** A request that changes the Session's extensions and drops a platform pin is refused with 409.
- **Failure.** When a platform package cannot be imported, the Session is not created. When the tool profile cannot run extensions, the Session is not created either. A Session that silently lacks the platform's Hooks is the failure this design must prevent.
- **Upgrade.** A new revision reaches new Sessions. Existing Sessions keep the revision they started with, as with any package today.

With no list configured, nothing changes.

### 3. HTTP Hooks on an internal network

Implemented. A Worker refuses `http` Hooks whose target is a private, link-local or shared address. Package Hooks are always fail-closed, so the refusal blocks the action that the Hook guards.

`QWEN_MANAGED_HOOK_ALLOW_PRIVATE_NETWORK=true` in the Worker's environment lifts this for every `http` Hook on that Worker. `169.254.169.254`, `100.100.100.200` and the known metadata host names stay refused; other metadata addresses, such as `169.254.170.2` on AWS, have to be blocked by the Worker's network policy. HTTP MCP servers never had this limit.

The switch belongs to the Worker and not to a package, because a Workspace operator can publish packages and must not be able to open the network for them. A list of allowed hosts was considered and left out: Shell commands and HTTP MCP servers on the same Worker already reach whatever the network policy allows, so the list would not be a boundary.

### 4. Acceptance

The external Worker design records a successful run for a Skill script, an MCP tool and `command` Hooks. `http` Hooks and failure recovery have no record. Before real traffic moves, run this matrix on external Workers with platform packages:

| Case                                           | `command` Hook | `http` Hook | stdio MCP | HTTP MCP |
| ---------------------------------------------- | -------------- | ----------- | --------- | -------- |
| Allowed or successful                          | required       | required    | required  | required |
| Hook blocks, or tool returns an error          | required       | required    | required  | required |
| Timeout, then the next Turn works              | required       | required    | required  | required |
| Cancel while it runs                           | required       | required    | required  | required |
| Worker restarts while idle, then the next Turn | required       | required    | required  | required |
| Worker is killed while it runs                 | required       | required    | required  | required |

For the last row the outcome may stay unknown by design. The run must show that the Turn can be cancelled and the Session used again.

## Scope

Platform packages do not depend on the Worker type. Local and SSH Workers can run them too, but on Linux they need the delegated cgroup. External Workers are chosen here because a container from the chart does not have one.

Two limits are deliberate and can be lifted later with optional fields, without changing existing configurations:

- **One list and one set of values for the whole deployment.** A host whose tenants need different Hooks or credentials is not covered.
- **No exemption for Sessions that cannot run extensions,** for example Sessions with file tools only. Starting strict is the safe direction: a deployment that relied on Sessions without the platform's Hooks would break if the rule became stricter later.

The local CLI and `qwen serve` are out of scope.

## Order

1. The private network switch. Done.
2. Platform packages. This is testable without the chart, on the existing Compose example.
3. External mode in the chart.
4. The acceptance matrix, on a preview deployment with the platform's real packages.

## Constraints and risks

- **Weaker isolation.** `developer-process-group` stops registered process groups. A child that leaves its group, for example with `setsid`, can survive. This is acceptable for Hooks and MCP servers that the platform maintains itself. It is not a sandbox for untrusted code.
- **Memory.** Each stdio MCP connection keeps one extra Node launcher of about 44 MB ([measurement](2026-10-19-mcp-stdio-containment.md)).
- **First Turn.** Package installation happens before the first model call. Its cost with the platform's real packages is not measured.
- **SSH Workers.** They drop every `QWEN_MANAGED_*` variable at startup, so the private network switch does not work there.
- **Shared fate.** A broken platform package stops all new Sessions of the deployment. Publish a new revision on a preview deployment first, and keep the previous archive so that the list can point back to it.

## Acceptance criteria

- A user without extension permissions creates a Session with no `extensionPins`, and the platform's Hooks and MCP servers work in its first Turn.
- The same holds with `extensionPins: []` and with the caller's own packages.
- A request that drops a platform package is refused.
- A Session is not created when a platform package is missing or its import fails.
- Without a configured list and with `runtime.mode: local`, the chart renders the same manifests as before.
- The matrix in section 4 has a recorded run.

## Open questions

- Does the platform already run a service that can start Workers and implement the provider calls? Without one, external mode cannot be used, and a provider has to be built first.
