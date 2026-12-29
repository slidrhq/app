import { expect, test } from '@playwright/test';
import {
  calls,
  chat,
  collectErrors,
  currentSlide,
  input,
  openChat,
  say,
  slides,
  turns,
} from './agent-helpers';

/*
 * The deck tool's chat in the shell (WG11-T01, T03), against the scripted mock agent: a slide is
 * built in front of the user, the Stage follows it, the turn can be undone, the design check
 * works out of sight, and a harness that fails says what to do.
 */

test('builds a slide in the chat, follows it on the Stage, and undoes the turn', async ({
  page,
}) => {
  const errors = collectErrors(page);
  await openChat(page, { script: 'deck-build' });
  await expect(page.getByText('מה נבנה?')).toBeVisible();
  const [blank] = await slides(page);

  const turn = await say(page, 'צור שקף פתיחה');
  await expect(page.getByTestId('chat-user')).toHaveText('צור שקף פתיחה');
  await expect(turn).toHaveAttribute('data-outcome', 'completed');

  // The deck grew by the slide, and the Stage is on it (AID-06).
  const deck = await slides(page);
  expect(deck.map((s) => s.archetype)).toEqual([undefined, 'hero']);
  expect(await currentSlide(page)).toBe(deck[1]!.id);
  await expect(page.getByTestId('filmstrip').getByRole('option')).toHaveCount(2);

  // What the turn did, in plain words, and not the call that did it; Markdown is drawn.
  expect(await calls(page)).toEqual(['slide_create_from_html:ok']);
  const did = turn.getByTestId('turn-did');
  await expect(did).toContainText('נבנה שקף 2');
  await expect(turn).not.toContainText('slide_create');
  await expect(turn.locator('strong')).toHaveText('תוכנית העבודה לשנת 2027');

  // "Undo changes" takes the whole turn back.
  await page.getByTestId('undo-turn').click();
  expect(await slides(page)).toEqual([blank]);
  await expect(turn.getByText('השינויים בוטלו')).toBeVisible();
  // What was undone is no longer said to be there.
  await expect(did).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('what a turn did leads to its slide, and shows nothing technical', async ({ page }) => {
  await openChat(page, { script: 'deck-build' });
  await say(page, 'צור שקף פתיחה');
  await say(page, 'הוסף שקף עם המספר המרכזי');
  const deck = await slides(page);
  expect(deck.map((s) => s.archetype)).toEqual([undefined, 'hero', 'bigNumber']);
  expect(await currentSlide(page)).toBe(deck[2]!.id);

  const first = turns(page).first().getByTestId('turn-did').getByTestId('slide-ref');
  // The link carries a picture of its slide, drawn small.
  await expect(first.locator('[data-element-id]').first()).toBeAttached();
  await first.click();
  expect(await currentSlide(page)).toBe(deck[1]!.id);
  await expect(chat(page).locator('pre')).toHaveCount(0);

  // A slide that moved is named by the number it has now.
  await page.evaluate(() => {
    const { bus } = window.slidr!;
    bus.dispatch({ type: 'slide.move', slideIds: [bus.deck.slides[1]!.id], toIndex: 2 });
  });
  await expect(first).toContainText('נבנה שקף 3');
});

test('warns before undoing a turn over changes made after it', async ({ page }) => {
  await openChat(page, { script: 'deck-build' });
  await say(page, 'צור שקף פתיחה');
  await page.evaluate(() => {
    const { bus } = window.slidr!;
    bus.dispatch({ type: 'slide.update', slideId: bus.deck.slides[1]!.id, patch: { name: 'x' } });
  });
  await page.getByTestId('undo-turn').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('לבטל גם את מה שנעשה אחרי התור?');
  await dialog.getByRole('button', { name: 'ביטול', exact: true }).click();
  expect(await slides(page)).toHaveLength(2);

  await page.getByTestId('undo-turn').click();
  await page.getByRole('dialog').getByRole('button', { name: 'בטל הכול' }).click();
  expect(await slides(page)).toHaveLength(1);
});

test('does not move the Stage when following is off', async ({ page }) => {
  await openChat(page, { script: 'deck-build' });
  const before = await currentSlide(page);
  await page.getByRole('button', { name: 'מעקב אחרי השקף הנבנה' }).click();
  await say(page, 'צור שקף פתיחה');
  expect(await slides(page)).toHaveLength(2);
  expect(await currentSlide(page)).toBe(before);
});

test('the design check sends the agent back, out of sight, until the slide is valid', async ({
  page,
}) => {
  await openChat(page, { script: 'quality-gate' });
  const turn = await say(page, 'צור שקף פתיחה');

  // The app's check and the agent's repair are the work's own business: nothing of them is shown.
  await expect(turn).toHaveAttribute('data-rounds', '1');
  await expect(turn).not.toContainText('בדיקת העיצוב');
  await expect(turn).not.toContainText('תוכן חורג מהשקף');

  expect(await calls(page)).toHaveLength(2);
  await expect(turn.getByTestId('gate-remaining')).toHaveCount(0);
  expect(await slides(page)).toHaveLength(2);
  // The follow-up is the app's, not a message of the user's.
  await expect(page.getByTestId('chat-user')).toHaveCount(1);
});

test('after two rounds the findings are left for the user, who can ask again', async ({ page }) => {
  await openChat(page, { script: 'gate-stuck' });
  const turn = await say(page, 'צור שקף פתיחה');
  await expect(turn).toHaveAttribute('data-rounds', '2');
  const left = turn.getByTestId('gate-remaining');
  await expect(left).toContainText('נשארו ממצאי עיצוב');
  // In the user's words alone: the check's message to the agent is not for them.
  await expect(left.getByRole('listitem')).toHaveText([/^שקף 2: \D+$/]);

  await left.getByRole('button', { name: 'נסה לתקן שוב' }).click();
  const retry = turns(page).nth(1);
  await expect(retry).toHaveAttribute('data-outcome', 'completed', { timeout: 30_000 });
  await expect(retry).toHaveAttribute('data-rounds', '1');
  await expect(retry.getByTestId('gate-remaining')).toHaveCount(0);
  await expect(page.getByTestId('chat-user')).toHaveCount(1);
});

test('shows what the agent is doing, and stops when asked', async ({ page }) => {
  await openChat(page, { script: 'slide-chat', speed: 1 });
  // The first turn only plays events; the second is a long streamed reply.
  await say(page, 'Build an opening slide');
  await input(page).fill('תן לי רעיונות');
  await input(page).press('Enter');

  const working = page.getByTestId('chat-working');
  await expect(working).toBeVisible();
  await expect(page.getByTestId('chat-send')).toHaveCount(0);
  await expect(turns(page).nth(1)).toContainText('מפת הדרכים');
  await page.getByTestId('chat-stop').click();

  const turn = turns(page).nth(1);
  await expect(turn).toHaveAttribute('data-outcome', 'interrupted');
  await expect(turn).toContainText('התור נעצר');
  await expect(working).toHaveCount(0);
  await expect(page.getByTestId('chat-send')).toBeVisible();
});

test('a failed call the agent got over is not shown, and a failed turn says what happened', async ({
  page,
}) => {
  const errors = collectErrors(page);
  await openChat(page, { script: 'errors' });
  const first = await say(page, 'Update the title');
  await expect(first).toHaveAttribute('data-outcome', 'completed');
  // A call that failed and that the agent got over is not the user's to know of.
  expect((await calls(page)).map((call) => call.split(':')[1])).toEqual(['failed', 'ok']);
  await expect(first).not.toContainText('נכשל');

  const second = await say(page, 'Again');
  await expect(second).toHaveAttribute('data-outcome', 'failed');
  const problem = second.getByTestId('chat-problem');
  await expect(problem).toHaveAttribute('data-kind', 'quota');
  await expect(problem).toContainText('המכסה מוצתה');
  // The card says it in the user's language: the program's English adds nothing.
  await expect(problem).not.toContainText('usage limit reached');

  const third = await say(page, 'And again');
  await expect(third.getByTestId('chat-problem')).toHaveAttribute('data-kind', 'tools_unavailable');
  expect(errors).toEqual([]);
});

test('Shift+Enter is a new line, and the English chat reads left to right', async ({ page }) => {
  await openChat(page, { script: 'deck-build', lang: 'en' });
  await expect(page.getByText('What shall we build?')).toBeVisible();
  await input(page).fill('Line one');
  await input(page).press('Shift+Enter');
  await input(page).pressSequentially('line two');
  await expect(input(page)).toHaveValue('Line one\nline two');
  await input(page).press('Enter');
  await expect(page.getByTestId('chat-user')).toHaveText('Line one\nline two');
  await expect(turns(page).first()).toHaveAttribute('data-outcome', 'completed');
  await expect(page.getByTestId('turn-did')).toContainText('Slide 2 built');
  await expect(page.getByTestId('undo-turn')).toHaveText('Undo changes');
});
