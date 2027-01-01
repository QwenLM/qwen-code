# D62: Linux process witness experiment

[English](design.md) | [简体中文](design.zh-CN.md)

## Gap and scope

D58 separated endpoint survival from process survival. At `95bcaae5225`, D55 requires independent domain evidence for D54. This standalone Rust binary and its tests exercise only synthetic direct children. No dependencies, Java bridge, build or distribution wiring, service, Git, D63 flow control or admission.

## Design and acceptance

- Linux with glibc 2.36+, procfs and pidfd support. Launch `/proc/self/exe` only. Hold the child unreaped with normal SIGCHLD disposition and no competing waiter until `pidfd_open`. Keep the original handle across reap and restart; poll it against a new live handle. Neither numeric IDs nor FD slots are durable identities. This does not force PID recycling.
- A cooperative child autobinds an abstract Unix listener and reports two slots over a private pipe. Check distinct live socket objects through that child's procfs before and after accept. After listener close require its slot absent, the accepted object unchanged and a round trip successful. Fail on missing observations. Unit tests run real fixtures with a `dup` alias slot, a listener left open or a nonzero exit and must see rejection plus cleanup. This assumes isolated peers and a synchronized fixture, not independent authentication or exclusion of copies.
- Keep a second child alive during the first exit. Require pidfd readability and successful reap separately. Before releasing a child, `finish` requires the handle's `fdinfo` `Pid:` to match that child and `poll` to report it live; tests reject cross-process, already-dead and deadline-missing slow-exit handles. Unit tests also require `poll` with a positive timeout to report a live blocked child as not exited. Even all tracked exits leave writer coverage unknown: never emit domain exit. Errors fail the run; dropping a live guard kills and waits only its own unreaped child. Run under the external deadline in [E2E](E2E.md).

## Open boundary

An independent witness for immutable image, full Binding, ownership, FD continuity and all writers is still needed. No D54 Probe or JVM clock evidence (2/3/5 second budgets); sealed RELAY and SERVER each still need fresh CUT_OFF and EXITED. No hostStopped, SQL drain or Clone enablement.
