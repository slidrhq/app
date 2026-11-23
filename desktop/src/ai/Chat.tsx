import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import { useStore } from 'zustand';
import { shallow } from 'zustand/shallow';
import { useStoreWithEqualityFn } from 'zustand/traditional';
import type { LintFinding, SessionScope } from '@slidr/agent-tools';
import {
  Ai,
  ArrowUp,
  Check,
  ChevronDown,
  CircleAlert,
  CircleStop,
  FileText,
  FileUp,
  Image as ImageIcon,
  LocateFixed,
  Paperclip,
  ScanEye,
  Square,
  TriangleAlert,
  Undo2,
  X,
  Zap,
} from '@slidr/ui/icons';
import {
  Button,
  cx,
  Dialog,
  DialogContent,
  EmptyState,
  Icon,
  IconButton,
  ScrollArea,
  Skeleton,
  Spinner,
  Textarea,
  Toggle,
  Tooltip,
} from '@slidr/ui';
import { threadIdOf, type Activity, type Attachment, type ChatThread } from '../agent/agentService';
import type {
  AssistantEntry,
  ChatEntry,
  ChatProblem,
  EntryAttachment,
  GatePart,
  GateReport,
  ToolPart,
  ToolTarget,
  UserEntry,
} from '../agent/transcript';
import { exportCard } from '../export/card';
import { ExportCard } from '../export/ExportCard';
import { pickFiles } from '../objects/insert';
import { ask, openSettings, tell, useAssetResolver, useDeck, useEditor } from '../shell';
import { TemplateDraftCard } from '../templates/DraftCard';
import { actionLabel } from './actionLabels';
import { accepted, ATTACHABLE, pastedFiles, readAttachment, refusals } from './attachments';
import { ConversationBar } from './Conversations';
import { NO_DRAFT, type Draft } from './drafts';
import { FocusChip } from './FocusChip';
import { focusKind, useFocus, type Focus } from './focus';
import { Gallery } from './Gallery';
import { MarkdownView } from './MarkdownView';
import { he } from './messages';
import { ModelPicker } from './ModelPicker';
import { ChatSetup, useChatSetup } from './ChatSetup';
import { harnessName, installDescription, signsInWithoutWindow } from '../agent/harnessLook';
import { OutlineAnswer, OutlineCard } from './Outline';
import { CancelSignIn } from './CancelSignIn';
import { aiOf, navigateTo, setFollow, useAiPreferences } from './runtime';
import { DECK } from './sessions';
import { activityLabel, targetSlideNumber, toolIcon, toolLabel } from './toolLabels';

/*
 * The AI chat (SPEC 11.8, WG11-T01; ADR-072): the conversation as it streams, a chip for every
 * tool call, the design check's follow-ups as folded status lines, "undo changes" on every turn
 * that changed the deck, and a card that says what to do when the agent cannot run. There is one
 * chat, a deck session: what the user has selected goes to the agent with each message, and the
 * chip beside the composer says what that is. The conversation of an HTML import is one of its
 * conversations, on a session of its own (SPEC 13.3). The export of the File menu asks its
 * questions here too, on a card that never reaches the agent (ADR-123).
 */

/**
 * One conversation of a scope, in the document that is open now. A panel keeps what this gives
 * for as long as it gives the same: when another document is opened the chat is taken again,
 * since the one from before was the old document's and its session is gone, though the slide
 * or the elements may carry the same ids (the same file opened again).
 */
export function useConversation(scope: SessionScope, id: string): ChatThread {
  const { sessions } = aiOf(useEditor());
  const key = JSON.stringify(scope);
  const opened = useStore(sessions.opened);
  // The scope is compared by value: a caller may build it anew on every render. And `opened`
  // is not read, it is what makes the chat be asked for again.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => sessions.thread(scope, id), [sessions, key, id, opened]);
}

/**
 * The thread of a scope in the open deck. The panel that shows it is where the scope's session
 * lives: a conversation the panel has moved on from lets its session go.
 */
export function useThread(scope: SessionScope): ChatThread {
  const editor = useEditor();
  const { agent, sessions } = aiOf(editor);
  const key = JSON.stringify(scope);
  // A scope may keep several conversations (CHT-U07): the panel shows the one chosen.
  const id = useStore(agent.shown, (shown) => shown[threadIdOf(scope)] ?? threadIdOf(scope));
  const thread = useConversation(scope, id);
  // A deck that is opened again picks up at the conversation that was written in last: when
  // the panel comes up, and when a document is opened under a panel that is up already.
  const opened = useStore(sessions.opened);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => void agent.restore(scope), [agent, key, opened]);
  useEffect(() => sessions.show(thread), [sessions, thread]);
  return thread;
}

/* ---------------------------------------------------------------- tool chips */

function ChipState({ state }: { state: ToolPart['state'] }) {
  const { t } = useTranslation('ai');
  return (
    <span className="inline-flex size-control-sm shrink-0 items-center justify-center">
      {state === 'running' ? (
        <Spinner className="text-ui-fg-muted" />
      ) : state === 'ok' ? (
        <Icon icon={Check} className="text-ui-success-fg" />
      ) : (
        <Icon icon={CircleAlert} className="text-ui-danger-fg" />
      )}
      <span className="sr-only">{t(`chip.${state}`)}</span>
    </span>
  );
}

function Detail({ label, children }: { label: string; children: string }) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-xs font-medium text-ui-fg-muted">{label}</span>
      <pre
        dir="ltr"
        className="max-h-40 overflow-auto rounded-inset bg-ui-field p-2 text-start text-xs leading-5 whitespace-pre-wrap wrap-anywhere text-ui-fg"
      >
        {children}
      </pre>
    </div>
  );
}

/** One tool call (CHT-U02): what it did in plain words, a click to its target, and details. */
function ToolChip({ part }: { part: ToolPart }) {
  const { t } = useTranslation('ai');
  const editor = useEditor();
  const [open, setOpen] = useState(false);
  const slideNumber = useDeck((s) => targetSlideNumber(s.deck, part.target));
  const target = slideNumber > 0 ? part.target : undefined;
  return (
    <div
      data-testid="tool-chip"
      data-tool={part.name}
      data-state={part.state}
      className="rounded-control border border-ui-line"
    >
      <div className="flex h-control items-center gap-0.5 px-0.5">
        <button
          type="button"
          disabled={!target}
          aria-label={target ? `${toolLabel(t, part, slideNumber)}. ${t('chip.goTo')}` : undefined}
          onClick={() => target && navigateTo(editor, target)}
          className="flex h-control-sm min-w-0 flex-1 cursor-default items-center gap-2 rounded-inset px-2 text-start text-sm text-ui-fg transition-colors hover:bg-ui-hover active:bg-ui-pressed disabled:hover:bg-transparent"
        >
          <Icon icon={toolIcon(part)} className="text-ui-fg-muted" />
          <span className="truncate">{toolLabel(t, part, slideNumber)}</span>
        </button>
        <ChipState state={part.state} />
        <IconButton
          icon={ChevronDown}
          size="sm"
          label={t('chip.details')}
          aria-expanded={open}
          noTooltip
          className={cx('transition-transform', open && 'rotate-180')}
          onClick={() => setOpen(!open)}
        />
      </div>
      {open && (
        <div className="flex flex-col gap-2 border-t border-ui-line p-2">
          <Detail label={t('chip.input')}>{JSON.stringify(part.input, null, 2)}</Detail>
          {part.summary && <Detail label={t('chip.result')}>{part.summary}</Detail>}
        </div>
      )}
    </div>
  );
}

/* ---------------------------------------------------------------- the design check */

function isRule(rule: string): rule is Exclude<keyof typeof he.rule, 'other'> {
  return rule !== 'other' && Object.hasOwn(he.rule, rule);
}

/** What a report holds, a line per slide not looked at and per finding; a click goes there. */
function ReportList({ report }: { report: GateReport }) {
  const { t } = useTranslation('ai');
  const editor = useEditor();
  // The numbers of the report's slides, read after every change to the deck and drawn again only
  // when one of them changes.
  const slideIds = [...report.unseen, ...report.findings.map((finding) => finding.slideId)];
  const numbers = useStoreWithEqualityFn(
    editor.deck,
    (s) => slideIds.map((slideId) => targetSlideNumber(s.deck, { slideId })),
    shallow,
  );
  const numberOf = (slideId: string) => numbers[slideIds.indexOf(slideId)] ?? 0;
  const ruleName = (rule: string) => (isRule(rule) ? t(`rule.${rule}`) : t('rule.other', { rule }));
  const row = (key: string, target: ToolTarget, label: string, detail?: string) => (
    <li key={key}>
      <button
        type="button"
        onClick={() => navigateTo(editor, target)}
        className="flex w-full cursor-default flex-col gap-0.5 rounded-inset px-2 py-1 text-start transition-colors hover:bg-ui-hover active:bg-ui-pressed"
      >
        <span className="text-sm text-ui-fg">{label}</span>
        {detail && (
          <span dir="ltr" className="text-start text-xs text-ui-fg-muted">
            {detail}
          </span>
        )}
      </button>
    </li>
  );
  return (
    <ul className="flex flex-col">
      {report.unseen.map((slideId) => {
        const n = numberOf(slideId);
        return row(
          `look-${slideId}`,
          { slideId },
          n ? t('gate.unseen', { n }) : t('gate.unseenGone'),
        );
      })}
      {report.findings.map((finding: LintFinding, i) => {
        const n = numberOf(finding.slideId);
        const rule = ruleName(finding.rule);
        return row(
          `fix-${i}`,
          { slideId: finding.slideId, elementIds: finding.elementIds },
          n ? t('gate.finding', { n, rule }) : t('gate.findingGone', { rule }),
          finding.message,
        );
      })}
    </ul>
  );
}

/** A follow-up of the design check, as a folded status line and not as a message (QG-06). */
function GateLine({ part }: { part: GatePart }) {
  const { t } = useTranslation('ai');
  const [open, setOpen] = useState(false);
  return (
    <div data-testid="gate-line" data-round={part.round} className="rounded-control bg-ui-field">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex h-control w-full cursor-default items-center gap-2 rounded-control px-2.5 text-start text-sm text-ui-fg-muted transition-colors hover:bg-ui-hover active:bg-ui-pressed"
      >
        <Icon icon={ScanEye} />
        <span className="min-w-0 flex-1 truncate">{t('gate.line')}</span>
        <span className="shrink-0 text-xs">{t('gate.round', { n: part.round })}</span>
        <Icon icon={ChevronDown} className={cx('transition-transform', open && 'rotate-180')} />
      </button>
      {open && (
        <div className="px-1 pb-1">
          <ReportList report={part} />
        </div>
      )}
    </div>
  );
}

/** What the design check gave up on, with "try to fix again" (QG-05). */
function Remaining({
  report,
  disabled,
  onRetry,
}: {
  report: GateReport;
  disabled: boolean;
  onRetry: () => void;
}) {
  const { t } = useTranslation('ai');
  return (
    <div
      data-testid="gate-remaining"
      className="flex flex-col gap-2 rounded-panel border border-ui-line p-3"
    >
      <div className="flex items-start gap-2">
        <Icon icon={TriangleAlert} className="mt-0.5 text-ui-warning-fg" />
        <div className="flex min-w-0 flex-col gap-0.5">
          <p className="text-sm font-medium text-ui-fg">{t('gate.remainingTitle')}</p>
          <p className="text-sm text-ui-fg-muted">{t('gate.remainingBody')}</p>
        </div>
      </div>
      <ReportList report={report} />
      <div>
        <Button variant="soft" size="sm" disabled={disabled} onClick={onRetry}>
          {t('gate.retry')}
        </Button>
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------- problems */

function isProblemKind(kind: string): kind is Exclude<keyof typeof he.problem, 'other'> {
  return kind !== 'other' && Object.hasOwn(he.problem, kind);
}

type Setup = ReturnType<typeof useChatSetup>;

/** The problems that are the agent's program itself: they are put right in the conversation. */
const SETUP_PROBLEMS = ['not_installed', 'not_logged_in', 'unavailable'];

/**
 * The problems the card explains in its own words. The rest (a failed check, an error the agent
 * reported, the unknown) keep the program's message under the body: it is all there is to go on.
 */
const EXPLAINED_PROBLEMS = [
  'not_installed',
  'not_logged_in',
  'quota',
  'network',
  'tools_unavailable',
  'process_exited',
];

const isSetupProblem = (entry: ChatEntry | undefined) =>
  entry?.type === 'assistant' && SETUP_PROBLEMS.includes(entry.problem?.kind ?? '');

/**
 * Whether the setup problem of the turn at `index` was put right: the conversation went on from
 * it, and the next turn, once it has begun, did not meet one again.
 */
const settledAt = (entries: readonly ChatEntry[], index: number) => {
  const after = entries.slice(index + 1);
  return (
    isSetupProblem(entries[index]) &&
    after.length > 0 &&
    !isSetupProblem(after.find((entry) => entry.type === 'assistant'))
  );
};

/**
 * Why the agent could not run, and what to do about it (CHT-U09). With `setup`, the card of the
 * last turn, a missing or signed-out agent is put right here: installed, signed in, checked
 * again (the user may have fixed it meanwhile) or swapped for another agent. A `settled` card
 * stays as it was left, put right, once the conversation goes on from it.
 */
function ProblemCard({
  problem,
  setup,
  settled = false,
}: {
  problem: ChatProblem;
  setup?: Setup;
  settled?: boolean;
}) {
  const { t } = useTranslation('ai');
  const descriptor = SETUP_PROBLEMS.includes(problem.kind) ? setup?.descriptor : undefined;
  const state = descriptor ? setup?.state : undefined;
  // The agent the problem was about: another one chosen since is judged by its own state.
  const [origin] = useState(descriptor?.id);
  const [rechecked, setRechecked] = useState(false);
  const checked = rechecked || descriptor?.id !== origin;
  const status = state?.connection?.status;
  // A check behind a connection that was ready is a check all the same, here.
  const busy = state?.busy ?? (state?.checking ? 'connecting' : undefined);
  // A connection kept from before the problem may still say "ready": then the problem is right.
  const live = status && (checked || status.state !== 'ready') ? status.state : undefined;
  const fixed = settled || (live === 'ready' && !state?.error);
  const shown = fixed ? undefined : (live ?? problem.kind);
  const kind = shown && isProblemKind(shown) ? shown : 'other';
  const act = (work: Promise<unknown>) =>
    void work.catch(() => undefined).finally(() => setRechecked(true));
  // Where the body says what went wrong, the program's own words say no more, in English.
  const detail =
    state?.error ??
    (EXPLAINED_PROBLEMS.includes(kind) ? undefined : live ? status?.detail : problem.message);
  return (
    <div
      role="alert"
      data-testid="chat-problem"
      data-kind={problem.kind}
      data-fixed={fixed || undefined}
      className={cx(
        'flex items-start gap-2.5 rounded-panel p-3',
        fixed ? 'bg-ui-field' : 'bg-ui-danger-soft',
      )}
    >
      <Icon
        icon={fixed ? Check : CircleAlert}
        className={cx('mt-0.5', fixed ? 'text-ui-success-fg' : 'text-ui-danger-fg')}
      />
      <div className="flex min-w-0 flex-col gap-0.5">
        <p className="text-sm font-medium text-ui-fg">
          {fixed ? t('repair.fixedTitle') : t(`problem.${kind}.title`)}
        </p>
        <p className="text-sm text-ui-fg">
          {fixed
            ? t('repair.fixedBody')
            : descriptor && kind === 'not_installed'
              ? t(`setup.${installDescription(descriptor.id)}`, { name: harnessName(descriptor) })
              : t(`problem.${kind}.body`)}
        </p>
        {descriptor && busy && (
          <p className="flex items-center gap-2 pt-1 text-sm text-ui-fg-muted">
            <Spinner />
            {t(`setup.${busy}`)}
          </p>
        )}
        {descriptor && busy === 'signingIn' && signsInWithoutWindow(descriptor.id) && (
          <div className="flex pt-1.5">
            <CancelSignIn harness={descriptor.id} size="sm" />
          </div>
        )}
        {descriptor && setup && !busy && !fixed && !setup.choosingHarness && (
          <div className="flex flex-wrap gap-1.5 pt-1.5">
            {kind === 'not_installed' && (
              <Button
                size="sm"
                variant="primary"
                onClick={() => act(setup.agent.setup.run(descriptor.id, 'install'))}
              >
                {t('setup.install')}
              </Button>
            )}
            {kind === 'not_logged_in' && (
              <Button
                size="sm"
                variant="primary"
                onClick={() => act(setup.agent.setup.run(descriptor.id, 'login'))}
              >
                {t('setup.signIn')}
              </Button>
            )}
            <Button size="sm" variant="soft" onClick={() => setup.reselect(true)}>
              {t('repair.otherAgent')}
            </Button>
            <Button
              size="sm"
              variant="soft"
              onClick={() => act(setup.agent.setup.connect(descriptor.id, true))}
            >
              {t('repair.recheck')}
            </Button>
          </div>
        )}
        {problem.kind === 'invalid_input' && (
          <Button size="sm" variant="ghost" onClick={() => openSettings('agent')}>
            {t('settings:agent.configure')}
          </Button>
        )}
        {detail && !fixed && (
          <p dir="ltr" className="text-start text-xs wrap-anywhere text-ui-fg-muted">
            {detail}
          </p>
        )}
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------- the files of a message */

/** A file of the conversation, sent or being written, which the chat can open (ADR-143). */
type OpenFile = (file: Attachment | EntryAttachment) => void;

/**
 * A URL of the bytes of a picture of the message being written, while it is shown (ADR-143).
 * The effect makes it and revokes it, as the photo tiles of the stock tab do, and tells it after
 * it has run: an effect that is undone at once (StrictMode runs each one twice) tells nothing.
 * Before the screen is painted, so the picture does not come in after its name.
 */
function useDraftPicture(file: Attachment): string | undefined {
  const [made, setMade] = useState<{ file: Attachment; url: string }>();
  useLayoutEffect(() => {
    if (!file.mime.startsWith('image/')) return;
    const url = URL.createObjectURL(new Blob([file.bytes.slice()], { type: file.mime }));
    let live = true;
    void Promise.resolve().then(() => live && setMade({ file, url }));
    return () => {
      live = false;
      URL.revokeObjectURL(url);
    };
  }, [file]);
  return made?.file === file ? made.url : undefined;
}

/** Where a picture sent with a message is drawn from: its asset, while the deck still has it. */
function useSentPicture(file: EntryAttachment): string | undefined {
  const resolveAsset = useAssetResolver();
  const asset = useDeck((s) => (file.assetId ? s.deck.assets[file.assetId] : undefined));
  return asset ? resolveAsset(asset) : undefined;
}

/**
 * A file of a message (CHT-U05, ADR-143). A picture is a small picture of itself, which shows it
 * larger when pressed; any other file is its name, which opens it in the program the system
 * opens its kind with. A picture there is nothing to draw from, or that does not draw (a kind
 * the webview does not know), is shown and opened as a file.
 */
function FileChip({
  name,
  kind,
  src,
  onOpen,
  onRemove,
}: {
  name: string;
  kind: 'image' | 'file';
  src: string | undefined;
  onOpen: () => void;
  onRemove?: () => void;
}) {
  const { t } = useTranslation('ai');
  const [broken, setBroken] = useState<string>();
  const [viewing, setViewing] = useState(false);
  const focusRing =
    'outline-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ui-focus';
  if (kind === 'image' && src && broken !== src) {
    return (
      <span data-testid="attachment" data-kind="image" className="relative size-14 shrink-0">
        <Tooltip content={name}>
          <button
            type="button"
            aria-label={t('composer.view', { name })}
            data-testid="attachment-open"
            className={cx(
              'block size-full overflow-hidden rounded-control border border-ui-line bg-ui-raised transition-colors hover:border-ui-line-strong',
              focusRing,
            )}
            onClick={() => setViewing(true)}
          >
            <img
              src={src}
              alt=""
              draggable={false}
              className="size-full object-cover"
              onError={() => setBroken(src)}
            />
          </button>
        </Tooltip>
        {onRemove && (
          <IconButton
            icon={X}
            size="sm"
            label={t('composer.remove', { name })}
            noTooltip
            className="absolute -end-1.5 -top-1.5 size-5 rounded-full border border-ui-line bg-ui-raised shadow-overlay"
            onClick={onRemove}
          />
        )}
        <Dialog open={viewing} onOpenChange={setViewing}>
          <DialogContent
            title={<span dir="auto">{name}</span>}
            size="wide"
            closeLabel={t('composer.close')}
            data-testid="attachment-view"
          >
            {/* At its own size at most: a small picture is not blown up into a blur. */}
            <div className="flex justify-center rounded-small bg-ui-canvas p-3">
              <img
                src={src}
                alt={name}
                draggable={false}
                className="max-h-[70vh] max-w-full object-contain"
              />
            </div>
          </DialogContent>
        </Dialog>
      </span>
    );
  }
  return (
    <span
      data-testid="attachment"
      data-kind={kind}
      className="flex h-control-sm max-w-full items-center rounded-control border border-ui-line pe-1 text-xs text-ui-fg"
    >
      <button
        type="button"
        aria-label={t('composer.open', { name })}
        data-testid="attachment-open"
        className={cx(
          'flex h-full min-w-0 items-center gap-1.5 rounded-control ps-2 pe-1 transition-colors hover:bg-ui-hover',
          focusRing,
        )}
        onClick={onOpen}
      >
        <Icon icon={kind === 'image' ? ImageIcon : FileText} className="text-ui-fg-muted" />
        <span dir="auto" className="min-w-0 truncate">
          {name}
        </span>
      </button>
      {onRemove && (
        <IconButton
          icon={X}
          size="sm"
          label={t('composer.remove', { name })}
          noTooltip
          className="size-5"
          onClick={onRemove}
        />
      )}
    </span>
  );
}

/** A file of the message being written. */
function DraftFile({
  file,
  onOpen,
  onRemove,
}: {
  file: Attachment;
  onOpen: OpenFile;
  onRemove: () => void;
}) {
  const src = useDraftPicture(file);
  return (
    <FileChip
      name={file.name}
      kind={file.mime.startsWith('image/') ? 'image' : 'file'}
      src={src}
      onOpen={() => onOpen(file)}
      onRemove={onRemove}
    />
  );
}

/** A file sent with a message. */
function SentFile({ file, onOpen }: { file: EntryAttachment; onOpen: OpenFile }) {
  const src = useSentPicture(file);
  return <FileChip name={file.name} kind={file.kind} src={src} onOpen={() => onOpen(file)} />;
}

/* ---------------------------------------------------------------- a turn */

/** What the user asked: their words, or the name of the action they pressed (SPEC 4.3). */
function UserMessage({ entry, onOpen }: { entry: UserEntry; onOpen: OpenFile }) {
  const { t } = useTranslation('ai');
  const words = entry.action ? actionLabel(t, entry.action) : entry.text;
  return (
    <div
      // With a role the name is read: "You", before the words of the message.
      role="article"
      aria-label={t('you')}
      data-testid="chat-user"
      data-action={entry.action?.id}
      className="ms-10 flex max-w-full flex-col gap-1.5 self-end rounded-panel bg-ui-accent-soft px-3 py-2 text-ui-fg"
    >
      {words && (
        <div
          dir={entry.action ? undefined : 'auto'}
          className="flex items-start gap-2 text-start text-md leading-6 whitespace-pre-wrap wrap-anywhere"
        >
          {entry.action && <Icon icon={Zap} className="mt-1 text-ui-accent-fg" />}
          {words}
        </div>
      )}
      {entry.attachments && entry.attachments.length > 0 && (
        <div className="flex flex-wrap items-center gap-1">
          {entry.attachments.map((file, i) => (
            <SentFile key={i} file={file} onOpen={onOpen} />
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * "Undo changes" of a turn that changed the deck (CHT-U04, CMD-06). Once the turn is undone it
 * says so; a turn that only left the history (it is long, or the deck was opened again) has
 * nothing to undo and nothing to say.
 */
function UndoTurn({ txId, disabled }: { txId: string; disabled: boolean }) {
  const { t } = useTranslation('ai');
  const { agent, undone } = aiOf(useEditor());
  // Read again after every change to the deck: undo and redo move the turn off and on the stack.
  // As a number, so the button is drawn again only when what it says changes: -1 without a turn.
  const otherEdits = useDeck(() => agent.undoInfo(txId)?.otherEdits ?? -1);
  const wasUndone = useStore(undone, (s) => s.turns.has(txId));
  const info = otherEdits < 0 ? undefined : { otherEdits };
  if (!info) {
    return wasUndone ? (
      <span className="self-start text-xs text-ui-fg-muted">{t('turn.undone')}</span>
    ) : null;
  }
  const undo = async () => {
    if (info.otherEdits > 0) {
      const answer = await ask({
        title: t('turn.undoTitle'),
        body: t('turn.undoBody', { count: info.otherEdits }),
        actions: [
          { id: 'cancel', label: t('turn.cancel') },
          { id: 'undo', label: t('turn.undoConfirm'), variant: 'danger' },
        ],
        cancelId: 'cancel',
      });
      if (answer !== 'undo') return;
    }
    agent.undoTurn(txId);
  };
  return (
    <Button
      variant="ghost"
      size="sm"
      icon={Undo2}
      disabled={disabled}
      data-testid="undo-turn"
      className="-ms-2.5 self-start text-ui-fg-muted"
      onClick={() => void undo()}
    >
      {t('turn.undo')}
    </Button>
  );
}

/** An outline the agent proposed: drawn as a card, not as a chip (AID-03). */
const isOutline = (
  part: AssistantEntry['parts'][number],
): part is ToolPart & { name: 'outline_propose' } =>
  part.type === 'tool' && part.name === 'outline_propose' && part.state !== 'failed';

function AssistantTurn({
  entry,
  busy,
  last,
  thread,
  setup,
  settled,
  onRetry,
}: {
  entry: AssistantEntry;
  busy: boolean;
  /** Nothing was said after this turn: what it offered still waits for an answer. */
  last: boolean;
  thread: ChatThread;
  /** The chat's setup, for the turn whose problem can still be put right. */
  setup?: Setup;
  /** The agent was put right after this turn's problem, and the conversation went on. */
  settled: boolean;
  onRetry: () => void;
}) {
  const { t } = useTranslation('ai');
  // The outline the turn ends on waits for an answer, which comes after all the turn says.
  const outline = entry.parts.findLast(isOutline);
  const waits = last && !busy && entry.outcome === 'completed';
  return (
    <article
      aria-label={t('agent')}
      data-testid="chat-assistant"
      data-outcome={entry.outcome}
      className="flex flex-col gap-2"
    >
      {entry.parts.map((part, i) =>
        part.type === 'text' ? (
          <MarkdownView key={i} text={part.text} />
        ) : isOutline(part) ? (
          // An outline is shown as what it is, not as a chip (AID-03).
          <OutlineCard
            key={`${part.id}-${i}`}
            part={part}
            entryId={entry.id}
            thread={thread}
            open={waits && part === outline}
          />
        ) : part.type === 'tool' ? (
          // A harness may reuse a call id in a later round of the same run.
          <ToolChip key={`${part.id}-${i}`} part={part} />
        ) : (
          <GateLine key={`gate-${part.round}`} part={part} />
        ),
      )}
      {outline && <OutlineAnswer part={outline} entryId={entry.id} thread={thread} open={waits} />}
      {entry.problem && <ProblemCard problem={entry.problem} setup={setup} settled={settled} />}
      {entry.remaining && <Remaining report={entry.remaining} disabled={busy} onRetry={onRetry} />}
      {entry.outcome === 'interrupted' && (
        <p className="flex items-center gap-1.5 text-xs text-ui-fg-muted">
          <Icon icon={CircleStop} />
          {t('turn.interrupted')}
        </p>
      )}
      {entry.txId && entry.outcome && <UndoTurn txId={entry.txId} disabled={busy} />}
    </article>
  );
}

/* ---------------------------------------------------------------- working, composing */

/** "Working…" with what the agent is doing right now (CHT-U03). */
function Working({ activity, stopping }: { activity: Activity | null; stopping: boolean }) {
  const { t } = useTranslation('ai');
  const slideNumber = useDeck((s) =>
    activity?.kind === 'tool' ? targetSlideNumber(s.deck, activity.target) : 0,
  );
  const label = stopping ? t('activity.stopping') : activityLabel(t, activity, slideNumber);
  return (
    <div
      role="status"
      data-testid="chat-working"
      className="flex items-center gap-2 text-sm text-ui-fg-muted"
    >
      <Spinner />
      <span className="truncate">{label}</span>
    </div>
  );
}

/**
 * Takes files into the message being written (CHT-U05): as many as it still has room for, of the
 * kinds it takes (ADR-143), from the file dialog, a paste or a drop on the chat. `refused` says
 * why files of the last offer are not in the message, until the files change again.
 */
function useAttaching(draft: () => Draft, onDraft: (change: (draft: Draft) => Draft) => void) {
  const { t } = useTranslation('ai');
  const [refused, setRefused] = useState<string[]>([]);
  const add = async (offered: readonly File[]) => {
    const offer = accepted(offered, draft().files.length);
    setRefused(refusals(t, offer));
    const read = await Promise.all(offer.files.map((file) => readAttachment(file)));
    // Into the draft as it is by now: reading a file takes a while.
    if (read.length > 0) onDraft((now) => ({ ...now, files: [...now.files, ...read] }));
  };
  return { refused, add, clear: () => setRefused([]) };
}

type Attaching = ReturnType<typeof useAttaching>;

/** Whether what is dragged is files of the system, not words or a picture of the deck. */
const carriesFiles = (event: DragEvent) => event.dataTransfer.types.includes('Files');

/**
 * The chat takes files dropped anywhere on it into the message being written (ADR-143), and
 * says where they go while they are dragged over it. A drag goes in and out of every element it
 * passes; it has left the chat when it has left as many as it entered.
 */
function useFileDrop(enabled: boolean, onFiles: (files: File[]) => void) {
  const [over, setOver] = useState(false);
  const depth = useRef(0);
  const leave = () => {
    depth.current = 0;
    setOver(false);
  };
  // A drag that was over the chat when the composer went (the setup took its place) has left
  // it: it must not be shown over the chat when the composer is back.
  if (!enabled && over) setOver(false);
  useEffect(() => {
    if (!enabled) depth.current = 0;
  }, [enabled]);
  if (!enabled) return { over: false, handlers: {} };
  return {
    over,
    handlers: {
      onDragEnter: (event: DragEvent) => {
        if (!carriesFiles(event)) return;
        event.preventDefault();
        depth.current += 1;
        setOver(true);
      },
      onDragOver: (event: DragEvent) => {
        if (!carriesFiles(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
      },
      onDragLeave: (event: DragEvent) => {
        if (!carriesFiles(event)) return;
        depth.current = Math.max(0, depth.current - 1);
        if (depth.current === 0) setOver(false);
      },
      onDrop: (event: DragEvent) => {
        if (!carriesFiles(event)) return;
        event.preventDefault();
        leave();
        onFiles(Array.from(event.dataTransfer.files));
      },
    },
  };
}

function Composer({
  focus,
  threadId,
  busy,
  stopping,
  draft,
  attaching,
  onDraft,
  onOpen,
  onSend,
  onStop,
}: {
  /** What the message is about; null in a chat that is not about the selection. */
  focus: Focus | null;
  /** The conversation the chat shows: the one its picker of model and effort chooses for. */
  threadId: string;
  busy: boolean;
  stopping: boolean;
  /**
   * What is being written, words and files. It is kept outside the chat (`drafts.ts`), so it is
   * there when the panel comes back to this chat, and a suggestion can put words here.
   */
  draft: Draft;
  /** What takes files into the draft: the chat's, which takes dropped files too. */
  attaching: Attaching;
  onDraft: (change: (draft: Draft) => Draft) => void;
  onOpen: OpenFile;
  onSend: (text: string, files: readonly Attachment[]) => void;
  onStop: () => void;
}) {
  const { t } = useTranslation('ai');
  const { text, files } = draft;
  const { refused, add, clear } = attaching;
  const follow = useAiPreferences((s) => s.follow);
  const field = useRef<HTMLTextAreaElement>(null);
  const ready = (text.trim().length > 0 || files.length > 0) && !busy;
  const send = () => {
    if (!ready) return;
    onSend(text, files);
    onDraft(() => NO_DRAFT);
    clear();
    field.current?.focus();
  };
  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    // A pasted screenshot is a file; pasted words stay the field's own business.
    const pasted = pastedFiles(event.clipboardData, files.length);
    if (pasted.length === 0) return;
    event.preventDefault();
    void add(pasted);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // Enter sends; with Shift it is a new line. While an IME composes, Enter is the IME's.
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    send();
  };
  return (
    <div className="flex shrink-0 flex-col gap-1.5 px-4 pt-2 pb-4">
      {focus && <FocusChip focus={focus} />}
      {files.length > 0 && (
        <div
          role="list"
          aria-label={t('composer.attached')}
          data-testid="composer-files"
          className="flex flex-wrap items-center gap-1"
        >
          {files.map((file, i) => (
            <DraftFile
              key={i}
              file={file}
              onOpen={onOpen}
              onRemove={() => {
                onDraft((now) => ({ ...now, files: now.files.filter((_, at) => at !== i) }));
                clear();
              }}
            />
          ))}
        </div>
      )}
      {refused.map((words) => (
        <p
          key={words}
          role="alert"
          data-testid="files-refused"
          className="text-xs text-ui-danger-fg"
        >
          {words}
        </p>
      ))}
      <Textarea
        ref={field}
        // The text finds its own direction; the placeholder keeps the panel's.
        dir={text ? 'auto' : undefined}
        value={text}
        aria-label={t('composer.label')}
        placeholder={t(`composer.placeholder.${focus ? focusKind(focus) : 'import'}`)}
        data-testid="chat-input"
        onChange={(event) => {
          const typed = event.target.value;
          onDraft((now) => ({ ...now, text: typed }));
        }}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        footer={
          <div className="flex items-center gap-1">
            <IconButton
              icon={Paperclip}
              size="sm"
              label={t('composer.attach')}
              data-testid="chat-attach"
              onClick={() => void pickFiles(ATTACHABLE, true).then(add)}
            />
            <Toggle
              icon={LocateFixed}
              size="sm"
              label={t('composer.follow')}
              pressed={follow}
              onPressedChange={setFollow}
            />
            <ModelPicker threadId={threadId} />
            <span className="min-w-0 flex-1" />
            {busy ? (
              <IconButton
                icon={Square}
                size="sm"
                variant="secondary"
                label={t('composer.stop')}
                loading={stopping}
                data-testid="chat-stop"
                onClick={onStop}
              />
            ) : (
              <IconButton
                icon={ArrowUp}
                size="sm"
                variant="primary"
                label={t('composer.send')}
                shortcut="Enter"
                disabled={!ready}
                data-testid="chat-send"
                onClick={send}
              />
            )}
          </div>
        }
      />
    </div>
  );
}

/* ---------------------------------------------------------------- the chat */

/** Keeps the list at its end while content arrives, unless the user scrolled up to read. */
function useStickToEnd(version: unknown) {
  const frame = useRef<HTMLDivElement>(null);
  const stuck = useRef(true);
  const viewport = () =>
    frame.current?.querySelector<HTMLElement>('[data-radix-scroll-area-viewport]') ?? null;
  const onScroll = () => {
    const view = viewport();
    if (view) stuck.current = view.scrollHeight - view.scrollTop - view.clientHeight < 48;
  };
  useLayoutEffect(() => {
    const view = viewport();
    if (view && stuck.current) view.scrollTop = view.scrollHeight;
  }, [version]);
  return { frame, onScroll, stick: () => (stuck.current = true) };
}

function Loading() {
  const { t } = useTranslation('ai');
  return (
    <div role="status" aria-label={t('loading')} className="flex flex-col gap-3 p-4">
      <Skeleton className="ms-10 h-9" />
      <Skeleton className="h-4 w-48" />
      <Skeleton className="h-4 w-64" />
    </div>
  );
}

/**
 * Ready-made openings for an empty chat (CHT-U08), by what the user points at: a selection, a
 * slide that has something on it, or an empty deck.
 */
const SUGGESTIONS = {
  deck: ['topic', 'document', 'improve'],
  slide: ['redesign', 'shorten', 'visual'],
  object: ['reword', 'shorten', 'tone'],
} as const;

/** Each puts its words into the composer, for the user to finish or to send as they are. */
function Suggestions({ focus, onPick }: { focus: Focus; onPick: (prompt: string) => void }) {
  const { t } = useTranslation('ai');
  // A slide with something on it is worked on; an empty one is where a deck starts.
  const filled = useDeck((s) => {
    const slide = focus.slideId ? s.deck.slides.find((one) => one.id === focus.slideId) : undefined;
    return Boolean(slide && slide.elements.length > 0);
  });
  const kind = focusKind(focus);
  const scope = kind === 'text' || kind === 'object' ? 'object' : filled ? 'slide' : 'deck';
  const of = (name: string, part: 'label' | 'prompt') =>
    t(`suggest.${scope}.${name}.${part}` as 'suggest.deck.topic.label');
  return (
    <div
      role="group"
      aria-label={t('suggest.title')}
      data-testid="chat-suggestions"
      data-for={scope}
      className="flex flex-wrap justify-center gap-1.5 px-4 pb-4"
    >
      {SUGGESTIONS[scope].map((name) => (
        <Button
          key={name}
          variant="soft"
          size="sm"
          data-suggestion={name}
          onClick={() => onPick(of(name, 'prompt'))}
        >
          {of(name, 'label')}
        </Button>
      ))}
    </div>
  );
}

/**
 * What the agent said, once its turn has ended, for a screen reader (UI-06). The messages are
 * not a live region themselves: words that arrive a few at a time would be read a few at a time,
 * over the line that says what the agent is doing. So the closing words of a turn are said
 * once, when it ends; a problem announces itself (`ProblemCard`).
 */
function closingWords(entries: readonly ChatEntry[], busy: boolean, stopped: string): string {
  const last = entries.at(-1);
  if (busy || last?.type !== 'assistant' || !last.outcome) return '';
  // The last thing it wrote, after whatever it did.
  const words = last.parts.reduce((text, part) => (part.type === 'text' ? part.text : text), '');
  // The marks of Markdown are not words.
  const plain = words
    .replace(/[*_`#>]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return last.outcome === 'interrupted' ? [plain, stopped].filter(Boolean).join(' ') : plain;
}

/**
 * The chat of a session: the AI chat, a deck session, by default; the conversation of an HTML
 * import is shown with it on its own session, which is about a file and not about a selection.
 * `afterMessages`: what the app itself has to say at the end of the conversation.
 */
export function Chat({
  scope = DECK,
  afterMessages,
}: {
  scope?: SessionScope;
  afterMessages?: ReactNode;
}) {
  const { t } = useTranslation('ai');
  const thread = useThread(scope);
  const state = useStore(thread.store);
  const last = state.entries.at(-1);
  const setup = useChatSetup(last?.type === 'assistant' ? last.problem : undefined);
  // "Export…" of the File menu asks its questions here, after the conversation (ADR-123).
  const exporting = useStore(exportCard, (s) => s.open);
  const focus = useFocus();
  const deck = scope.kind === 'deck';
  const said = closingWords(state.entries, state.busy, t('turn.interrupted'));
  const { frame, onScroll, stick } = useStickToEnd(state);
  // What is being written belongs to what the chat is about, whichever of its conversations is
  // shown, and outlives this component (`drafts.ts`).
  const { drafts } = aiOf(useEditor());
  const subject = threadIdOf(scope);
  const draft = useStore(drafts.store, (all) => all[subject] ?? NO_DRAFT);
  const onDraft = (change: (draft: Draft) => Draft) => drafts.change(subject, change);
  // Read when the files are offered, not when the chat was drawn: two offers may follow at once.
  const attaching = useAttaching(() => drafts.store.getState()[subject] ?? NO_DRAFT, onDraft);
  /** Opens a file of the conversation (ADR-143), and says so when it could not. */
  const open: OpenFile = (file) => {
    thread
      .open(file)
      .catch(
        () =>
          void tell(t('composer.openFailed', { name: file.name }), t('composer.openFailedBody')),
      );
  };
  const pick = (prompt: string) => {
    drafts.change(subject, (now) => ({ ...now, text: prompt }));
    // The caret goes after the words, where an opening that ends mid-sentence is finished.
    requestAnimationFrame(() => {
      const field = document.querySelector<HTMLTextAreaElement>('[data-testid="chat-input"]');
      field?.focus();
      field?.setSelectionRange(prompt.length, prompt.length);
    });
  };

  // A missing or signed-out agent is put right in the card of the turn it failed, not in a
  // second setup under it; choosing another agent, and its model, is the setup's.
  const inCard =
    isSetupProblem(state.entries.at(-1)) &&
    !!setup.descriptor &&
    !setup.choosingHarness &&
    setup.state?.connection?.status.state !== 'ready';
  // Who makes the images is asked once the turn is over: a job that met a provider that could
  // not run must not take the Stop button away from the turn still running (ADR-140).
  const setupShown = setup.needed && !(setup.images && state.busy);
  const composing = !setupShown && !setup.checking;
  // Files dropped on the chat go into the message, while there is a message to write.
  const drop = useFileDrop(composing, (files) => void attaching.add(files));

  let content: ReactNode;
  if (exporting && state.entries.length === 0) {
    // The export asks nothing of the agent: it is shown before the setup, or in place of the
    // openings of an empty chat.
    content = (
      <div className="flex flex-col gap-4 p-4">
        <ExportCard />
      </div>
    );
  } else if (!state.ready || (state.entries.length === 0 && setup.checking)) {
    content = <Loading />;
  } else if (state.entries.length === 0 && setupShown) {
    content = <ChatSetup setup={setup} />;
  } else if (state.entries.length === 0) {
    content = (
      <>
        <EmptyState
          icon={Ai}
          title={t(deck ? 'empty.deck.title' : 'empty.import.title')}
          description={t(deck ? 'empty.deck.body' : 'empty.import.body')}
          className="min-h-56"
        />
        {deck && <Suggestions focus={focus} onPick={pick} />}
        {afterMessages && <div className="flex flex-col gap-4 px-4 pb-3">{afterMessages}</div>}
      </>
    );
  } else {
    content = (
      <div className="flex flex-col gap-4 px-4 pt-1 pb-3">
        {state.entries.map((entry, index) =>
          entry.type === 'user' ? (
            <UserMessage key={entry.id} entry={entry} onOpen={open} />
          ) : (
            <AssistantTurn
              key={entry.id}
              entry={entry}
              busy={state.busy}
              last={index === state.entries.length - 1}
              thread={thread}
              setup={index === state.entries.length - 1 ? setup : undefined}
              settled={settledAt(state.entries, index)}
              onRetry={() => void thread.retryFixes(entry.id)}
            />
          ),
        )}
        {state.busy && <Working activity={state.activity} stopping={state.stopping} />}
        {afterMessages}
        {setupShown && !inCard && <ChatSetup setup={setup} midway />}
        {exporting && <ExportCard />}
      </div>
    );
  }

  return (
    // The messages scroll; the options the agent offered and the composer stay in place.
    <div
      data-testid="chat"
      data-scope={scope.kind}
      data-thread={thread.id}
      className="relative flex min-h-0 flex-1 flex-col"
      {...drop.handlers}
    >
      {drop.over && (
        // Over everything the chat shows, and in the way of nothing: the drop lands on the chat.
        <div
          aria-hidden
          data-testid="chat-drop"
          className="pointer-events-none absolute inset-2 z-10 flex flex-col items-center justify-center gap-2 rounded-panel border-2 border-dashed border-ui-accent bg-ui-panel/90 text-sm font-medium text-ui-accent-fg"
        >
          <Icon icon={FileUp} size="lg" />
          {t('composer.drop')}
        </div>
      )}
      <ConversationBar thread={thread} />
      <div
        ref={frame}
        onScrollCapture={onScroll}
        className="flex min-h-0 flex-1 flex-col select-text"
      >
        <ScrollArea className="min-h-0 flex-1">{content}</ScrollArea>
      </div>
      {/* A conversation that is opened is not news: only what ends while it is open is said. */}
      <p key={thread.id} role="status" className="sr-only" data-testid="chat-said">
        {said && `${t('agent')}: ${said}`}
      </p>
      {deck && <Gallery />}
      {/* A template the agent drafted is shown before anything is saved (THM-06). */}
      {deck && <TemplateDraftCard />}
      {composing && (
        <Composer
          focus={deck ? focus : null}
          threadId={thread.id}
          busy={state.busy}
          stopping={state.stopping}
          draft={draft}
          attaching={attaching}
          onDraft={onDraft}
          onOpen={open}
          onSend={(text, files) => {
            stick();
            void thread.send(text, files.length > 0 ? { attachments: files } : {});
          }}
          onStop={() => void thread.stop()}
        />
      )}
    </div>
  );
}
