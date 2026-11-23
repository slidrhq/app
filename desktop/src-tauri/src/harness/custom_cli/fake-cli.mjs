// A stand-in for a CLI of the custom agent protocol (docs/custom-agent-cli.md), for the adapter's
// tests (`custom_cli.rs`) without a real one. Its conversations are files `<id>.json` in the
// folder FAKE_STORE names; FAKE_STATE is what `status` says (`ready`, `not_logged_in`). What a
// turn's text says picks what it does:
//   "hang"   text deltas every 20ms until it is ended
//   "crash"  writes to standard error and exits with 3, without an error line
//   "quota"  reports a quota error
//   anything else: thinking, "echo: " and the text, one app tool call, and a completed turn
// Each turn writes probe.json into its working folder: the request, its arguments and what it
// found in its environment.
//
// FAKE_IMAGES is what `describe` says of images, as JSON; without it, none. `image` writes the
// request it was given, its arguments, its working folder and what was in it to image.json of
// FAKE_STORE, and what the prompt (or an edit's instruction) says picks what it does:
//   "hang"     appends to image.beat of FAKE_STORE every 20ms until it is ended
//   "crash"    writes to standard error and exits with 3, without a result line
//   "refuse"   a generation_failed error, as a refusal by a content policy
//   "escape"   names a file outside its folder as the image
//   "nothing"  exits with 0 and no result line
//   "text"     makes a file that is not an image
//   anything else: a PNG of the shape asked for, 1600 pixels wide for 16:9
// With FAKE_STATE not_logged_in it reports not_logged_in.
/* global process, setInterval, Buffer */
import fs from 'node:fs';
import path from 'node:path';

const out = (line) => process.stdout.write(JSON.stringify(line) + '\n');
// Exit once what was written has gone out: pipes can be asynchronous on Windows.
const exit = (code, complaint = '') =>
  process.stdout.write('', () => process.stderr.write(complaint, () => process.exit(code)));

/** The header of a PNG of the given size: enough to be recognised and measured. */
function png(width, height) {
  const bytes = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  bytes.writeUInt32BE(13, 8);
  bytes.write('IHDR', 12, 'ascii');
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  bytes[24] = 8;
  bytes[25] = 6;
  return bytes;
}

/** The size of the picture made for each shape. */
const SHAPES = {
  '16:9': [1600, 900],
  '4:3': [1600, 1200],
  '1:1': [1200, 1200],
  '3:4': [1200, 1600],
  '9:16': [900, 1600],
};
const [, , namespace, subcommand] = process.argv;
const state = process.env.FAKE_STATE ?? 'ready';
const store = process.env.FAKE_STORE ?? '.';

if (namespace !== 'slidr') {
  process.stderr.write('not a Slidr subcommand\n');
  process.exit(2);
}

const read = () =>
  new Promise((resolve) => {
    let text = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => (text += chunk));
    process.stdin.on('end', () => resolve(JSON.parse(text)));
  });

switch (subcommand) {
  case 'describe':
    // Counted, so that a test sees how often the app asks.
    fs.appendFileSync(path.join(store, 'describes.log'), '.');
    out({
      protocol: [1],
      name: 'Acme Agent',
      version: '0.4.2',
      glyph: 'A',
      agent: {
        capabilities: { streaming: true, imageInput: true, thinking: true },
        builtinTools: [],
      },
      images: process.env.FAKE_IMAGES ? JSON.parse(process.env.FAKE_IMAGES) : null,
    });
    break;
  case 'status':
    out({ state, account: state === 'ready' ? 'Acme Pro' : null, detail: null });
    break;
  case 'models':
    if (state !== 'ready') {
      out({ type: 'error', kind: 'not_logged_in', message: 'Sign in to Acme.' });
      process.exit(1);
    }
    out({
      models: [
        { id: 'acme-large', label: 'Acme Large', effortLevels: ['low', 'high'] },
        { id: 'acme-fast', label: 'Acme Fast' },
      ],
      default: 'acme-large',
    });
    break;
  case 'turn': {
    const request = await read();
    fs.writeFileSync(
      'probe.json',
      JSON.stringify({
        request,
        argv: process.argv.slice(2),
        script: process.argv[1],
        agentDir: process.env.SLIDR_AGENT_DIR,
        protocol: process.env.SLIDR_PROTOCOL,
        token: process.env.SLIDR_MCP_TOKEN,
        region: process.env.ACME_REGION,
      }),
    );
    const { id, resume } = request.session;
    const file = path.join(store, `${id}.json`);
    const exists = fs.existsSync(file);
    if (!resume && exists) {
      out({ type: 'error', kind: 'session_exists', message: `A conversation ${id} exists.` });
      process.exit(1);
    }
    if (resume && !exists) {
      out({ type: 'error', kind: 'resume_failed', message: `No conversation ${id}.` });
      process.exit(1);
    }
    if (request.text === 'crash') {
      process.stderr.write('Connecting…\nthe model went away\n');
      process.exit(3);
    }
    if (request.text === 'quota') {
      out({ type: 'error', kind: 'quota', message: 'The usage limit was reached.' });
      out({ type: 'turn_completed', outcome: 'failed' });
      process.exit(1);
    }
    if (!resume) {
      fs.writeFileSync(file, JSON.stringify({ turns: [] }));
      out({ type: 'session_started', sessionId: id, model: request.model });
    }
    if (request.text === 'hang') {
      setInterval(() => out({ type: 'text_delta', text: '.' }), 20);
      break;
    }
    out({ type: 'thinking_delta', text: 'thinking' });
    out({ type: 'text_delta', text: 'echo: ' });
    out({ type: 'text_delta', text: request.text });
    out({
      type: 'tool_call_started',
      id: 'call_1',
      name: 'slide_render',
      source: 'app',
      input: { slideId: 's_1' },
    });
    out({ type: 'tool_call_finished', id: 'call_1', ok: true, summary: 'rendered s_1' });
    out({ type: 'turn_completed', outcome: 'completed' });
    break;
  }
  case 'image': {
    const request = await read();
    fs.writeFileSync(
      path.join(store, 'image.json'),
      JSON.stringify({
        request,
        argv: process.argv.slice(2),
        cwd: process.cwd(),
        files: fs.readdirSync('.'),
        protocol: process.env.SLIDR_PROTOCOL,
        token: process.env.SLIDR_MCP_TOKEN ?? null,
        region: process.env.ACME_REGION,
      }),
    );
    if (state !== 'ready') {
      out({ type: 'error', kind: 'not_logged_in', message: 'Sign in to Acme.' });
      exit(1);
      break;
    }
    const said = request.operation === 'edit' ? request.instruction : request.prompt;
    if (said.includes('hang')) {
      setInterval(() => fs.appendFileSync(path.join(store, 'image.beat'), '.'), 20);
    } else if (said.includes('crash')) {
      exit(3, 'Drawing…\nthe image model went away\n');
    } else if (said.includes('refuse')) {
      out({
        type: 'error',
        kind: 'generation_failed',
        message: 'The request was refused by the content policy: it names a real person.',
      });
      exit(1);
    } else if (said.includes('nothing')) {
      exit(0);
    } else if (said.includes('escape')) {
      fs.writeFileSync(path.join(store, 'outside.png'), png(1600, 900));
      out({ type: 'image', file: '../outside.png', width: 1600, height: 900 });
      exit(0);
    } else if (said.includes('text')) {
      fs.writeFileSync('image.png', 'not a picture');
      out({ type: 'image', file: 'image.png', width: 1600, height: 900 });
      exit(0);
    } else {
      const [width, height] = SHAPES[request.aspect] ?? SHAPES['1:1'];
      fs.writeFileSync('image.png', png(width, height));
      out({ type: 'image', file: 'image.png', width, height });
      exit(0);
    }
    break;
  }
  default:
    process.stderr.write(`unknown subcommand ${subcommand}\n`);
    process.exit(2);
}
