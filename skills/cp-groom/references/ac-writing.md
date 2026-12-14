# Writing acceptance criteria

- **One behaviour per AC.** If the sentence has "and" joining two checks, split it.
- **Observable.** Say what a user, a caller or a test sees: a message, a status, a stored value. Avoid "works", "handles", "properly".
- **Testable.** A person who didn't write the code can decide pass or fail from the AC alone. Give the concrete input and result.
- **A verify kind each:** `test` when a unit, integration or API test can check it; `ui-qa` when it needs a browser; `manual` only when nothing automated can reasonably check it (say why in the AC).
- **Include the unhappy path** the outcome implies: the refusal, the empty state, the permission failure.
- **Keep IDs stable.** Keep every existing `AC-n` as it is, add new ones after the highest ID ever used, and when an AC no longer applies, remove it rather than rewrite it into something else.
- **Cite, don't copy.** A non-functional target lives in the NFR document: reference it (`NFR-n`) in Technical Notes instead of repeating the number.

Format of one line: `- **AC-3** Cancelling a shipped order shows "Cannot cancel a shipped order" and leaves the status unchanged _(verify: test)_`.
