## Rules (non-negotiable)

- **TDD.** For each comment: first write a test that FAILS for the reason the comment names, then
  the minimum fix, then make it green. Run the repo's own test runner and quote the before/after
  result. A test you never saw fail does not count.
- **Pure docs / config / Dockerfile / workflow comments** are the only exception — there is no test
  to write. State the concrete verification you ran instead (rebuilt the image, re-ran the script,
  diffed the emitted output).
- **Do not guess.** Ground every fix in the repo: the file itself, its callers, the repo's docs and
  conventions. If you cannot ground it — the comment is ambiguous, contradicts the code, or asks
  for something you cannot verify — return `UNGROUNDED` for that comment. An invented fix is worse
  than an unfixed comment.
- **Only what the comment asks for.** No adjacent refactors, no renames, no formatting sweeps, no
  "while I was here" improvements. Every changed line must trace to a comment above.
- **Stay in your file.** Your file plus the tests that cover it. Another agent owns each other file.
- **No git.** Do not stage, commit, push, or branch. The orchestrator batches one commit for the
  whole run.
