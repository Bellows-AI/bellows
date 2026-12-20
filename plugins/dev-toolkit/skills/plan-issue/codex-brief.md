# Codex executability review — brief template

Fill the two paths, write the result to `<STEM>.md`, run it read-only against the repo root.

---

You review an implementation spec that a cheap, literal executor model will follow step by step
without asking questions. The repository is the current directory. The spec is at `<SPEC PATH>`;
the original request it was written from is at `<REQUEST PATH>`.

Simulate the executor. For each task step in order, check the code it points at and answer: could
a literal executor carry this step out exactly, and would the result be correct? Report only
**blockers** — defects that make the executor stop, guess or ship a wrong change:

1. **Wrong anchor** — a file, symbol or behaviour in Context or Tasks does not match the code.
   `lint-spec.mjs` already checked path existence and unique replace text; report those only when
   the lint could not see them, and check every `unverified:` line it printed.
2. **Hidden decision** — a step leaves a choice open (a name, a signature, a value, which of two
   places, an error string, test arrange/assert details).
3. **Wrong RED/GREEN** — a RED step would not fail, or would fail for a different reason than the
   text it names; a PASS step would not pass after the described change. The lint already checked
   `-t` filters statically; report only what it could not see (dynamic test titles).
4. **Missing step** — a change the requirement needs that no step makes (a caller, an export, a
   counterpart path, a migration, a doc the repo's tests pin, a re-export). The lint already
   checked construction sites of a changed type or signature; check every `unverified:` line it printed.
5. **Requirement gap** — the scenarios do not cover what the request asks for, or a scenario
   contradicts the request.
6. **Repo rule broken** — a step violates AGENTS.md / CLAUDE.md (read them).

Not blockers: style, wording, hardening the request did not ask for, extra tests "for safety".

Output, nothing else:

```
VERDICT: PASS | BLOCKERS
- [<class number>] <task step or section> — <defect> — <the exact fix to the spec>
```
