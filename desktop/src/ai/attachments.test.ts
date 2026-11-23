import type { TFunction } from 'i18next';
import { describe, expect, it } from 'vitest';
import {
  accepted,
  isAttachable,
  MAX_BYTES,
  MAX_FILES,
  pastedFiles,
  readAttachment,
  refusals,
} from './attachments';
import { en, he } from './messages';

/* Files on their way into a message (CHT-U05): what a paste and a choice of files give it. */

const picture = (name: string) =>
  new File([new Uint8Array([137, 80, 78, 71])], name, { type: 'image/png' });

/** What a paste event carries, as far as `pastedFiles` reads it. */
function clipboard(files: File[], text = ''): DataTransfer {
  return {
    files,
    getData: (type: string) => (type === 'text/plain' ? text : ''),
  } as unknown as DataTransfer;
}

describe('a paste into the chat', () => {
  it('is a file when the clipboard holds a picture and no words: a screenshot', () => {
    const pasted = pastedFiles(clipboard([picture('image.png')]), 2);
    // A screenshot has no name of its own: it is numbered after the files the message has.
    expect(pasted.map((file) => [file.name, file.type])).toEqual([['pasted-3.png', 'image/png']]);
    expect(pastedFiles(clipboard([picture('chart.png')]), 0)[0]!.name).toBe('chart.png');
  });

  // The bug hunt's `ai-ui.md`, finding 4: copied cells of a spreadsheet come with a picture of
  // them, and the picture was attached in place of the text.
  it('is words when the clipboard holds words, whatever picture comes beside them', () => {
    expect(pastedFiles(clipboard([picture('image.png')], 'Q1\t120\nQ2\t150'), 0)).toEqual([]);
    // White space alone is not words.
    expect(pastedFiles(clipboard([picture('image.png')], ' \n'), 0)).toHaveLength(1);
  });

  it('is nothing to attach when there is no file, or no clipboard', () => {
    expect(pastedFiles(clipboard([], 'words'), 0)).toEqual([]);
    expect(pastedFiles(clipboard([]), 0)).toEqual([]);
    expect(pastedFiles(null, 0)).toEqual([]);
  });
});

/** A file of a size, without the bytes; of a media type when the system gave one. */
const sized = (name: string, size: number, type = '') => ({ name, size, type }) as File;

describe('the files offered to a message', () => {
  // The bug hunt's `ai-ui.md`, finding 11: a file over the limit, and an eleventh file, were
  // left out and nothing said so.
  it('are taken as far as they fit, and what is left out is told apart by why', () => {
    const big = sized('last-year.pptx', MAX_BYTES + 1);
    const edge = sized('exactly.pdf', MAX_BYTES);
    const small = sized('notes.md', 10);
    expect(accepted([big, small, edge], 0)).toEqual({
      files: [small, edge],
      unsupported: [],
      tooLarge: [big],
      tooMany: 0,
    });
    // A message that has eight files has room for two more.
    const many = Array.from({ length: 5 }, (_, i) => sized(`${i}.png`, 10));
    expect(accepted(many, MAX_FILES - 2)).toEqual({
      files: many.slice(0, 2),
      unsupported: [],
      tooLarge: [],
      tooMany: 3,
    });
    // A file too large for a message does not count against the room it has.
    expect(accepted([big, small], MAX_FILES - 1)).toMatchObject({ files: [small], tooMany: 0 });
    expect(accepted([small], MAX_FILES)).toEqual({
      files: [],
      unsupported: [],
      tooLarge: [],
      tooMany: 1,
    });
  });

  // ADR-143: the file dialog's list was its only check, and "All files", a paste or a drop
  // went around it.
  it('are of the kinds the file dialog offers, by extension or by media type', () => {
    for (const file of [
      sized('Brief.DOCX', 1),
      sized('scan.PDF', 1),
      sized('logo.svg', 1),
      // Excel on Windows names a CSV file as one of its own.
      sized('figures.csv', 1, 'application/vnd.ms-excel'),
      // A picture the system knows by its type alone, and a text file of any extension.
      sized('photo', 1, 'image/heic'),
      sized('server.log', 1, 'text/plain'),
    ]) {
      expect(isAttachable(file), file.name).toBe(true);
    }
    for (const file of [
      sized('setup.exe', 1, 'application/x-msdownload'),
      sized('archive.zip', 1, 'application/zip'),
      sized('clip.mp4', 1, 'video/mp4'),
      sized('old-brief.doc', 1, 'application/msword'),
      // A folder that is dropped arrives as a file with no type and no extension.
      sized('Pictures', 0),
    ]) {
      expect(isAttachable(file), file.name).toBe(false);
    }
  });

  it('leave out a file of another kind, whatever its size, and take the others', () => {
    const exe = sized('setup.exe', MAX_BYTES + 1, 'application/x-msdownload');
    const zip = sized('archive.zip', 10, 'application/zip');
    const small = sized('notes.md', 10);
    expect(accepted([exe, small, zip], 0)).toEqual({
      files: [small],
      unsupported: [exe, zip],
      tooLarge: [],
      tooMany: 0,
    });
    // A file of another kind takes no room either.
    expect(accepted([zip, small], MAX_FILES - 1)).toMatchObject({ files: [small], tooMany: 0 });
  });

  it('are refused in words that name the file and the limit, in both languages', () => {
    for (const messages of [he, en]) {
      // The translator of the chat, as far as these strings go.
      const keys = {
        'composer.unsupported': 'unsupported',
        'composer.tooLarge': 'tooLarge',
        'composer.tooMany': 'tooMany',
      } as const;
      const t = ((key: keyof typeof keys, values: Record<string, unknown>) =>
        messages.composer[keys[key]].replace(/\{\{(\w+)\}\}/g, (_, name: string) =>
          String(values[name]),
        )) as unknown as TFunction<'ai'>;
      const big = [sized('last-year.pptx', MAX_BYTES + 1), sized('board.xlsx', MAX_BYTES * 3)];
      const other = [sized('setup.exe', 1), sized('clip.mp4', 1)];
      const [kind, large, many] = refusals(t, {
        files: [],
        unsupported: other,
        tooLarge: big,
        tooMany: 2,
      });
      expect(kind).toContain('setup.exe, clip.mp4');
      expect(large).toContain('last-year.pptx, board.xlsx');
      expect(large).toMatch(/50 ?MB/);
      expect(many).toContain(String(MAX_FILES));
      expect(refusals(t, { files: [big[0]!], unsupported: [], tooLarge: [], tooMany: 0 })).toEqual(
        [],
      );
    }
  });
});

describe('a file read into a message', () => {
  it('has the media type of its extension when the system gave it none', async () => {
    const read = await readAttachment(new File([new Uint8Array([1])], 'logo.PNG'));
    expect(read).toMatchObject({ name: 'logo.PNG', mime: 'image/png' });
  });
});
