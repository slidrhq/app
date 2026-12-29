# ADR-145 — The agent's work in the user's words, not its tool calls

Status: Implemented on 2026-12-29. Replaces the tool chips of the chat (CHT-U02).

## Request

"כשיוצר את המצגת בצאט מציג את ה-tools שמשתמש בהם, כולל יכולת להציג in ו-out. המידע הזה לא רלוונטי למשתמש הממוצע בכלל [...] חוזר על עצמו, נראה לא טוב ולא תורם כלום." Ten concepts were drawn on the same conversation, five by Claude and five by Codex, and the user chose the combination of three: the agent's own words as the base, the approved outline as a live list while a deck is built, and one live line for everything else.

## Context

- Every tool call was a bordered row with its label, state, a jump to its target, and an unfolding of its arguments and result as JSON. Building a deck of ten slides gave 39 rows and six messages.
- The users are mostly not technical. A row says how the agent works, not what they get.
- What the rows did give had to stay: a sign that work goes on, how far it is, and a way to the slides.

## Decision

- **No tool call is shown**, neither its name nor its arguments or result. `outline_propose` stays a card, since it is an answer to the user. The transcript keeps the calls as before: a session that starts over is told of them, and what follows is read out of them (`desktop/src/ai/work.ts`).
- **The agent's words are the record of the work.** A slide they name by number, in any language of the app, is a link to it with a small picture (`slideMentions.ts`, `SlideRef.tsx`). The slides are kept by id with the text when the turn ends (`TextPart.slides`), so a link still leads to the same slide after slides are moved. Text of an earlier version has no ids, and its numbers are read as they are now. The picture is drawn only while it is in view.
- **The prompt says so to the agent**: the user sees only what it writes, so in work on several slides it says now and then what is ready and what comes next, and calls a slide by its number. It is also told that the short lines between two steps are in the user's language: one line of the conversation above was in English.
- **An approved outline marks its slides**: ready, in progress, not built yet. A slide is ready only when it is in the deck. The agent does not say which slide of the outline it is on, so slides are matched to the outline by title, and the rest in the order they were first written. A turn that was cut (stopped, out of quota) is continued by the next one. The notes of the slides are not shown once the outline is approved.
- **One line says what is being done now**, in the chat and in the status bar: "Designing slide 6…". During the building of an outline it also says how many slides are ready. A call with nothing to say of it reads as "Thinking…"; no tool name is ever shown.
- **A turn that changed the deck ends with what it changed** ("10 slides built", "Slide 3 updated", a link), beside "Undo changes".
- **The design check's follow-ups are not shown** (at the user's word, the same day; replaces the folded line of QG-06). While it runs the live line says "Checking the design…". What it could not settle is still left to the user on its card, with "Try to fix again": each finding by the name it has in the design check's panel, without the English message written for the agent, and findings of one rule on one slide as one line.
- **A call that failed is not shown.** The agent goes on, and says itself what it could not do. A turn that failed keeps its card.
- The strings are in all sixteen languages; those of the chips are gone.

## Consequences

- When the agent writes little, the chat says little: the live line, the outline and the end of the turn carry it.
- Matching by order can mark the wrong row when the agent builds out of order and changes the titles.
- The arguments and results of calls cannot be read in the app. They are in the deck's `chat/*.jsonl`.
- Tests read the calls from `data-tools` of a turn.
