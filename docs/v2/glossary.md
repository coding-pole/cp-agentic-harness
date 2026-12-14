# Harness v2 glossary

| Term | Meaning |
| --- | --- |
| **Release** | A named product version that planning targets. Its `kind` is `poc`, `mvp` or `release` (any later one). It is described by `context/product/releases/<release>.md`. In Linear it is a Project, and in GitHub a Milestone. |
| **Epic** (`E-n`) | A group of capabilities inside a release, with an outcome, an order and dependencies on other epics. It is defined in the release document. It replaces the v1 roadmap milestone. In Linear it is a project milestone, and in GitHub an issue labelled `epic` with sub-issues. |
| **Ticket** | One deliverable vertical slice. It is the unit of delivery: one ticket, one run, one PR. |
| **Draft ticket** | A ticket created by planning or ad hoc that has not passed grooming yet. |
| **Ready ticket** | A ticket that passes the readiness check and has a readiness record matching its current content hash (architecture §3.3). |
| **Readiness record** | `context/readiness/<ID>.json` plus the canonical snapshot `.md`. It records the human's "ready" confirmation and is the requirements approval for delivery (R-10). |
| **Content hash** | The sha256 of a ticket's canonical rendering. Status, comments and timestamps are excluded. |
| **Changed since ready** | A ticket whose content hash no longer matches its readiness record. Delivery shows the diff and asks again. |
| **Grooming** | Completing a ticket to the definition of ready and getting the human's confirmation. It runs standalone or in batch (`cp-groom`), or inside a run at `intake`. |
| **Planning package** | The accepted documents plus the accepted backlog draft for one release. |
| **Freeze** | The planning step that checks the package, publishes the tickets to the tracker or files, and makes one local commit. |
| **Planning state** | `context/planning/<release>/state.json`, which makes planning resumable. It has no runner gates. |
| **Document change** (`D<n>`) | A delta to a document above ticket level, found during delivery. It is approved by a `doc-change` decision and travels in the PR. |
| **Lowest proper level** | The rule that a change lands in the most specific artifact that can hold it: ticket < release doc < NFR / architecture / ADR < PRD (R-12). |
| **Tracker adapter** | A runner module for `files`, `github`, `linear` or `fake` that implements the interface in architecture §3.4. |
| **Status sync** | The runner moving a ticket's tracker status as delivery passes intake, the PR is marked ready, and the run is closed (architecture §3.5). |
| **Action object** | The single structured "what next" that `cp next` and `cp advance` return. Its kind is `skill`, `decision`, `wait`, `operator` or `done`. |
| **Self-opening attempt** | A stage skill opening its own runner attempt with `cp attempt` instead of relying on a manual `cp start` (R-18). |
| **Operator action** | Something only the human can do outside the conversation, such as logging into a tracker or fixing a CI runner. It is kept to a minimum. |
