import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { chat, choose, input, LOGO, messages, openApp, turnEnds } from './aifinish-helpers';

/*
 * The files of a chat message (CHT-U05, ADR-143), against the scripted mock agent: a picture is
 * shown as itself and larger when pressed, a document opens (in a plain page, in a tab of its
 * own; in the app, in the program the system opens its kind with), files dropped on the chat go
 * into the message, and a file of a kind the message does not take is refused in words.
 */

const composerFiles = (page: Page): Locator =>
  page.getByTestId('composer-files').getByTestId('attachment');
const refused = (page: Page): Locator => page.getByTestId('files-refused');

/** Whether a picture has been drawn from its source: a broken one has no width. */
function drawn(picture: Locator): Promise<boolean> {
  return picture.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0);
}

/** Sends what the composer holds, and waits for the turn. */
async function send(page: Page, words: string): Promise<void> {
  await input(page).fill(words);
  await input(page).press('Enter');
  await turnEnds(page, 1);
}

test('a picture of a message is shown as itself, and larger when it is pressed', async ({
  page,
}) => {
  await openApp(page, { script: 'deck-build' });
  await choose(page, () => page.getByTestId('chat-attach').click(), LOGO.path);
  const tile = composerFiles(page);
  await expect(tile).toHaveAttribute('data-kind', 'image');
  await expect.poll(() => drawn(tile.locator('img'))).toBe(true);

  // Pressed, it is shown in a dialog named after the file, and Esc puts it away.
  await tile.getByTestId('attachment-open').click();
  const view = page.getByTestId('attachment-view');
  await expect(view).toBeVisible();
  await expect(view).toContainText('aifinish-logo.png');
  await expect.poll(() => drawn(view.locator('img'))).toBe(true);
  await page.keyboard.press('Escape');
  await expect(view).toHaveCount(0);

  // Sent, it is drawn from the deck's copy of it, and still opens the same way.
  await send(page, 'השתמש בלוגו הזה');
  const sent = messages(page).getByTestId('attachment');
  await expect(sent).toHaveAttribute('data-kind', 'image');
  await expect.poll(() => drawn(sent.locator('img'))).toBe(true);
  await sent.getByTestId('attachment-open').click();
  await expect(page.getByTestId('attachment-view')).toBeVisible();
});

test('a document of a message opens, before it is sent and after', async ({ page }, testInfo) => {
  const brief = testInfo.outputPath('תדריך.md');
  mkdirSync(dirname(brief), { recursive: true });
  writeFileSync(brief, '# תדריך\n\nמצגת של עשר דקות.\n');
  await openApp(page, { script: 'deck-build' });
  await choose(page, () => page.getByTestId('chat-attach').click(), brief);
  await expect(composerFiles(page)).toHaveAttribute('data-kind', 'file');

  const opens = async (button: Locator) => {
    const tab = page.waitForEvent('popup');
    await button.click();
    const opened = await tab;
    expect(opened.url()).toMatch(/^blob:/);
    await opened.close();
  };
  await opens(composerFiles(page).getByTestId('attachment-open'));
  await send(page, 'בנה מצגת מהתדריך');
  await opens(messages(page).getByTestId('attachment-open'));
});

test('files dropped on the chat go into the message, and other kinds are refused', async ({
  page,
}) => {
  await openApp(page, { script: 'deck-build' });
  const zone = page.getByTestId('chat-drop');
  const files = await page.evaluateHandle(() => {
    const data = new DataTransfer();
    data.items.add(new File(['# Brief'], 'brief.md', { type: 'text/markdown' }));
    data.items.add(new File(['MZ'], 'setup.exe', { type: 'application/x-msdownload' }));
    return data;
  });

  // While files are dragged over the chat it says where they go, and it stops when they leave.
  await chat(page).dispatchEvent('dragenter', { dataTransfer: files });
  await expect(zone).toBeVisible();
  await chat(page).dispatchEvent('dragleave', { dataTransfer: files });
  await expect(zone).toHaveCount(0);

  // Words that are dragged are not files: the chat leaves them to the field.
  const words = await page.evaluateHandle(() => {
    const data = new DataTransfer();
    data.setData('text/plain', 'שלום');
    return data;
  });
  await chat(page).dispatchEvent('dragenter', { dataTransfer: words });
  await expect(zone).toHaveCount(0);

  await chat(page).dispatchEvent('dragenter', { dataTransfer: files });
  await chat(page).dispatchEvent('dragover', { dataTransfer: files });
  await chat(page).dispatchEvent('drop', { dataTransfer: files });
  await expect(zone).toHaveCount(0);
  await expect(composerFiles(page)).toHaveCount(1);
  await expect(composerFiles(page)).toContainText('brief.md');
  await expect(refused(page)).toHaveRole('alert');
  await expect(refused(page)).toContainText('setup.exe');
});

test('a file of another kind chosen under "All files" is refused in words', async ({
  page,
}, testInfo) => {
  const archive = testInfo.outputPath('last-year.zip');
  mkdirSync(dirname(archive), { recursive: true });
  writeFileSync(archive, 'PK');
  await openApp(page, { script: 'deck-build' });
  await choose(page, () => page.getByTestId('chat-attach').click(), archive);
  await expect(composerFiles(page)).toHaveCount(0);
  await expect(refused(page)).toContainText('last-year.zip');
  // The words name what a message takes.
  await expect(refused(page)).toContainText('PowerPoint');
});
