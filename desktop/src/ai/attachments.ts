/**
 * Files on their way into a message (CHT-U05): chosen in the file dialog, pasted, which is how a
 * screenshot arrives, or dropped on the chat (ADR-143). A file is read here, once; the agent
 * service stores it with the conversation and, when it is a picture, with the document.
 */
import type { TFunction } from 'i18next';
import type { Attachment } from '../agent/agentService';

/**
 * What the file dialog offers: the documents a deck is made from, and pictures. Word, PowerPoint
 * and Excel files reach the agent as Markdown the app reads them into (ADR-115).
 */
export const ATTACHABLE =
  'image/*,.pdf,.md,.txt,.docx,.pptx,.xlsx,.html,.htm,.csv,.json,text/plain,text/markdown,text/html';

/** The most files one message takes, and the largest of them: what the harness layer accepts. */
export const MAX_FILES = 10;
export const MAX_BYTES = 50 * 1024 * 1024;

/** The media type of a file the browser gave none for, by its name. */
function mimeOf(file: File): string {
  if (file.type) return file.type;
  const extension = /\.([^.]+)$/.exec(file.name)?.[1]?.toLowerCase();
  const known: Record<string, string> = {
    md: 'text/markdown',
    txt: 'text/plain',
    html: 'text/html',
    htm: 'text/html',
    csv: 'text/csv',
    json: 'application/json',
    pdf: 'application/pdf',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    svg: 'image/svg+xml',
  };
  return (extension && known[extension]) || '';
}

/**
 * Whether a message takes a file of this kind: one the file dialog offers (`ATTACHABLE`), by its
 * extension or its media type. A file chosen under "All files", pasted or dropped is held to the
 * same list (ADR-143): the agent could do nothing with any other.
 */
export function isAttachable(file: File): boolean {
  const mime = mimeOf(file).toLowerCase();
  const extension = /\.([^.]+)$/.exec(file.name)?.[1]?.toLowerCase();
  return ATTACHABLE.split(',').some((kind) => {
    if (kind.startsWith('.')) return extension === kind.slice(1);
    if (kind.endsWith('/*')) return mime.startsWith(kind.slice(0, -1));
    return mime === kind;
  });
}

export async function readAttachment(file: File, use?: string): Promise<Attachment> {
  return {
    name: file.name,
    mime: mimeOf(file),
    bytes: new Uint8Array(await file.arrayBuffer()),
    ...(use ? { use } : {}),
  };
}

/**
 * The files of a paste that is files and no words. A screenshot comes as a file named
 * `image.png`: it gets a name of its own.
 *
 * A clipboard that has words is pasted as words, whatever comes beside them: a spreadsheet
 * puts a picture of the copied cells next to their text, and a slide program a picture of the
 * copied object, and neither is what the user meant to send.
 */
export function pastedFiles(data: DataTransfer | null, taken: number): File[] {
  if (data?.getData('text/plain').trim()) return [];
  return Array.from(data?.files ?? []).map((file, index) =>
    file.name && file.name !== 'image.png'
      ? file
      : new File([file], `pasted-${taken + index + 1}.${file.type.split('/')[1] ?? 'png'}`, {
          type: file.type,
        }),
  );
}

/** What became of the files that were offered to a message. */
export interface Offer {
  /** The files the message takes. */
  files: File[];
  /** Left out: of a kind the message does not take. */
  unsupported: File[];
  /** Left out: larger than a file of a message may be. */
  tooLarge: File[];
  /** Left out: how many more than the message still had room for. */
  tooMany: number;
}

/**
 * The files a message can still take, of those offered, and what it leaves out, so that the
 * form can say so: a file that is dropped without a word looks like a button that did nothing.
 * `taken` is how many files the message has already.
 */
export function accepted(offered: readonly File[], taken: number): Offer {
  const kinds = offered.filter(isAttachable);
  const fits = kinds.filter((file) => file.size <= MAX_BYTES);
  const files = fits.slice(0, Math.max(0, MAX_FILES - taken));
  return {
    files,
    unsupported: offered.filter((file) => !isAttachable(file)),
    tooLarge: kinds.filter((file) => file.size > MAX_BYTES),
    tooMany: fits.length - files.length,
  };
}

/** Why files were left out, in the user's words and with the limit; nothing when none was. */
export function refusals(t: TFunction<'ai'>, { unsupported, tooLarge, tooMany }: Offer): string[] {
  return [
    ...(unsupported.length > 0
      ? [t('composer.unsupported', { names: unsupported.map((file) => file.name).join(', ') })]
      : []),
    ...(tooLarge.length > 0
      ? [
          t('composer.tooLarge', {
            mb: MAX_BYTES / (1024 * 1024),
            names: tooLarge.map((file) => file.name).join(', '),
          }),
        ]
      : []),
    ...(tooMany > 0 ? [t('composer.tooMany', { max: MAX_FILES })] : []),
  ];
}
