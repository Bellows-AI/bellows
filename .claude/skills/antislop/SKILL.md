---
name: antislop
description: Keep the dashboard's UI plain and quiet. Use before and after every change to what a person sees under web/src — a new page, panel, row, dialog, label, style or empty state — and when planning, mocking up or reviewing one. Ten checks (no colored left borders, no extra text, no nested dialogs, plain copy, cut twice, badges for exceptions, no layout shift, whole rows click, study real apps, one skeleton). Trigger phrases - "antislop", "unslop the UI", "does this look generated", "/antislop".
---

# Antislop: a plain, quiet UI

Every UI change passes these ten checks: once on the plan or mockup, once on the finished screenshots.
The rules with their code and tests are the "Quiet UI" section of `docs/design-system.md`; read it first.
Where the two disagree, that section wins.

## Before you build

1. **Study real apps.** For a new kind of screen or control, look at how two or three well-made products
   solve the same job, and at the nearest screen this dashboard already has. Reuse the existing pattern when it
   fits. Write down what you took. When you have no access to other products, compare with the nearest
   existing screen and say so.
2. **Say what the screen is for** in one sentence. Whatever does not serve it is not built.

## The ten checks

| # | Check | Fails when |
| --- | --- | --- |
| 1 | No colored left borders | a stripe on the left edge carries status or decoration |
| 2 | Delete extra text | a section has a description, or text repeats what the title, label or state already says |
| 3 | Never nest dialogs | a dialog, menu or picker opens a dialog on top of a dialog |
| 4 | Plain copy | a word is internal, an id is shown that nobody can act on, or one phrase repeats in a list |
| 5 | Critique, then delete more | the finished screen was not looked at a second time to remove something |
| 6 | Badges are for exceptions | a pill or colour marks a type, a default or an ordinary success |
| 7 | No layout shift | something appears, grows or moves when data lands, a poll runs or a control is hovered |
| 8 | The full row clicks | a row with a detail page opens only from its title |
| 9 | Study real apps | a new pattern was invented where a known one exists |
| 10 | One skeleton | a first read shows nothing, a spinner or its own placeholder instead of the shared `Skeleton` |

## After you build

1. Take the screenshots (`npm run verify:ui`, or the `ui` gate inside a task) and open them: light and dark, wide and
   phone, with no data, one row, many rows, long titles, a failed read and the first load.
2. Go through the ten checks on the pictures, not on the code.
3. **Cut twice.** Name what nobody would miss: a caption, an icon, a border, a colour, a count of zero, a second
   way to do the same thing. Remove it, then look once more. Never cut the consequence of an irreversible action or an
   access change, an error, a label a screen reader needs, or something the approved design or the issue asks for.
4. Report the result in the PR body under `## Antislop`: what was compared, what was removed, and every check that does not
   hold, with the reason. "All ten hold" needs the screenshots behind it.

A reviewer runs the same ten checks. A check that fails without a stated reason blocks the merge.
