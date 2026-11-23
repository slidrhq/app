# ADR-143 — The files of a chat message are seen, opened, dropped in, and checked for their kind

Status: Implemented on 2026-11-23 in the working tree; **not committed** at the time of this record.

## Request

"בצע בדיקה מדוקדקת של האפליקציה: איך מוסיפים קבצים לצ'אט? אילו קבצים נתמכים? האם ניתן להציג את הקבצים שהוספו?" (check how files are added to the chat, which are supported, and whether the added files can be shown). After the answer listed what was missing: "רוצה תמיכה בכל השיפורים" (support for all of the improvements).

## Context

The check found four gaps in the files of a message (CHT-U05):

- **Nothing could be seen.** A file was a chip with its name and an icon, in the composer and in the sent message. A picture had its asset id kept with the message "so the chat can show it", and the chat did not use it. Pressing a chip did nothing.
- **Nothing could be opened.** A document sent with a message was on disk, in the conversation's folder and beside the saved deck, and the app had no way to show it.
- **Files could not be dropped on the chat.** The paperclip button and a paste were the only ways in. Dropping a file on the Stage inserts it into the slide; the chat had no handler. (`dragDropEnabled: false` in `tauri.conf.json` is what lets HTML drops reach the page at all, the Stage's included.)
- **The kind of a file was not checked.** The file dialog's filter (`ATTACHABLE`) was the only check. "All files" in that dialog, or a paste of a file copied in Explorer, put any file in the message: an `.exe`, a `.zip` or a video reached the agent, which can read none of them.

## Decision

- **Pictures are shown.**
  - A picture is a 56 px tile of itself, in the composer and in the sent message.
  - The composer draws it from its bytes, through an object URL that its effect makes and revokes.
  - A sent picture is drawn from its asset in the deck.
  - Pressing the tile shows the picture in a dialog named after the file, at its own size at most, on the canvas colour.
  - A picture that cannot be drawn is shown and opened as a file. Such a picture is one whose asset left the deck, one the store could not keep, or a kind the webview does not draw (HEIC, TIFF).
  - The tile's name is in its tooltip and its accessible name ("הצגת logo.png").
- **Documents open in the program the system opens their kind with.**
  - The copy is made by Rust, `harness/opening.rs`. Opening the file in place would give the agent's folder an editor's lock file, and edits the agent never read.
  - Copies are kept under `<temp>/slidr-chat-files/<first 16 hex of SHA-256>/<name>`:
    - the same file opened again is the same copy;
    - two files of one name do not meet;
    - a copy the user changed is put back as it was sent;
    - a locked copy (still open) is opened as it is;
    - copies older than seven days are removed when the next one is made.
  - Only the kinds a message takes are handed to the system (`OPENABLE`, by extension, beside `ATTACHABLE`). The program is the system's choice, so a file that went around the dialog's check must not reach one.
  - `agent_open_attachment({ thread, name, workspaceId })` opens a sent file. It looks first in the conversation's folder, then in the open document's chat uploads, which keep the file after the session's folder is gone (`file_in`: only a file directly in that folder, found through no link that leads out).
  - `agent_open_file` (raw body, `x-file-name`) opens a file of the message being written, which is stored nowhere yet.
  - The message entry now keeps `path`: the name the file was stored as, which differs from its own name when another file of that name came first. A message of an earlier version has none, and its file is looked for by its name, sanitized as storing sanitizes it.
  - When a file cannot be opened, the app says so in a dialog. The file may no longer be kept, or no program opens its kind.
  - No capability was added for the webview. The commands are the app's, and the opener runs in Rust; the opener's permission stays `http` and `https` URLs only.
  - In a plain browser page (the Vite page, Playwright) the scripted agent opens the file in a tab of its own, from a blob.
- **Files can be dropped on the chat.**
  - The whole chat panel takes them while the composer is shown.
  - While files are dragged over it, a dashed frame over the panel says "שחררו כאן כדי לצרף להודעה".
  - Words or a picture of the deck that are dragged are not files, and the chat leaves them alone.
  - A drop goes through the same check and the same limits as the paperclip button and a paste. The function that takes files into the draft moved from the composer to the chat for that.
- **The kind of a file is checked wherever it comes from.**
  - `isAttachable` reads `ATTACHABLE` itself, so the list is written once: an extension, a media type, or a family (`image/*`).
  - A file the system gave no type is known by its extension. The pictures were added to that table.
  - A file of another kind is left out and named in the refusal, with what a message takes: "אי אפשר לצרף קבצים מהסוג הזה: setup.zip. אפשר לצרף תמונות, PDF, קובצי Word, PowerPoint ו-Excel וקובצי טקסט." It takes no room in the message, and its size does not matter.
  - The new strings are in Hebrew, English and the 14 translated languages.

## Consequences

- What the user sends is visible and can be checked before and after sending. The pictures are the same assets the agent places on slides, so a picture the user removed from the Uploads tab is shown as a file afterwards.
- The temporary folder holds a copy of each opened file for up to a week.
- Still not offered: opening the Markdown the app made of a Word, PowerPoint or Excel file (ADR-115 keeps it out of the chat), and dragging a picture from the Uploads tab into the chat.
- Checked on 2026-11-23:
  - Rust: `harness::opening` (3 tests) and `an_attachment_is_found_to_open_only_in_its_own_conversation`.
  - Vitest: `attachments.test.ts`, `agent.test.ts` (the IPC of both commands) and `agentService.test.ts` (`path` kept, `open` routed, refused without a client that opens).
  - Playwright: `e2e/aichat-files.spec.ts` (tile and dialog, a document opened before and after sending, a drop with a file of another kind, "All files"), and `aifinish-chat.spec.ts` updated for the tile.
  - Screenshots of the composer, the drop frame, the dialog and the sent message, in Hebrew light and English dark. The review made the dialog show a small picture at its own size; it had been blown up into a blur.
