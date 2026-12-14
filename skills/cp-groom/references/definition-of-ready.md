# Definition of ready

A ticket is ready when the runner's check passes and the user has confirmed it. The check (`cp ticket check`) enforces these rules:

| Rule | What it means |
| --- | --- |
| Outcome | The observable result for users or the business, one to three sentences. |
| Scope | What is built, as bullets. |
| Exclusions | What is deliberately not built. Never empty: write the nearest thing a reader might assume is included. |
| Acceptance criteria | At least one. Each is `AC-n`, one behaviour, observable, with a verify kind. IDs are unique, and an ID is never reused for different text. |
| Verify kinds | `test` (automated), `ui-qa` (checked in a browser) or `manual` (a person checks). |
| Open Questions | Exactly "None." A postponed question keeps the ticket a draft. |
| Dependencies | Every one exists in the backlog. |
| Document references | Each `doc_refs` entry resolves to a document and section. |
| Epic | In a planned release, an epic that the release document defines. |

## Light candidate

Set `light_candidate` for a bounded tweak, rename, UI copy change or test change whose verification is observable and whose scope is self-contained. It is a hint; delivery decides.

## Readiness is the user's reply

The confirmation is bound to the content shown. If the ticket changes afterwards, the confirmation no longer holds and the ticket needs confirming again.
