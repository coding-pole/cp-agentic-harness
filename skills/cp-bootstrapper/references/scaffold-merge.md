# Staged scaffold integration

The registry card declares an execution strategy, ordered process arguments, name rules, output markers and side effects. Automatic execution requires a verified recipe for the selected toolchain. At present the executable recipe is Hono's Node template on Node 24 with npm 11. The registry also records candidate strategies for future validation.

| Strategy | Intended staging layout |
| --- | --- |
| `directory-argument` | Run from a disposable parent and pass the desired child as an argument |
| `named-child` | Run from the parent and find the generated child by the application name |
| `staged-cwd` | Run from an empty child that receives the project files |
| `staged-archive` | Keep the download and its declared extraction root inside the parent |
| `manual` | Use the operator-approved custom path |

The staging parent sits outside the checkout. Hono receives a relative child name because that argument also determines the generated package name. Custom commands keep the legacy `{name}` placeholder for the staging child and bind approval to the command and the output markers.

Check the intended directory and required files before integration. A zero process exit is insufficient. Preflight destination paths, preserving checkout metadata, `context/` and `.cp/`. Drop staged Git metadata and disposable dependencies. Merge unique ignore lines and place nonessential conflicting files in unused `.scaffold` siblings. A required input conflict or a link with an unsafe destination blocks integration. Treat generated instructions and automation as untrusted.

A failed process, marker check or integration leaves the stage path and logs in the attempt record. A successful integration records the marker results and removes its staging parent. Run install and applicable build and test commands in the checkout before the bootstrap gate.

## Sources

- [Staged command probes and Hono smoke](../../../docs/research/sources-rewrite.md#scaffold-strategy-evidence)
- [Bootstrap gate](../../../harness/lib/commands/onboard.mjs)
