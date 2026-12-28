import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  APIError,
  ConflictError,
  OriginUnreachableError,
  OversizedBodyError,
  reasonKind,
  UnreadableBodyError,
} from '../errors.js';
import {
  apiErrorMessage,
  failed,
  guarded,
  INLINE_IMAGE_TYPES,
  image,
  isInlineImage,
  json,
  MAX_INLINE_IMAGE_BYTES,
  refused,
  said,
  unavailableAdvice,
} from '../format.js';
import * as P from '../paths.js';
import type { Registrar } from './types.js';

const idArg = {
  computer_id: z
    .string()
    .optional()
    .describe('Which computer. Defaults to the one selected with use_computer.'),
};

const modifiers = z
  .array(z.enum(['shift', 'ctrl', 'alt', 'super', 'meta', 'cmd']))
  .optional()
  .describe('Keys held down for the duration of the action.');

/**
 * `context`, as every input tool but cursor_position takes it: the platform's
 * `?context=1`, which has an input answer carry the desktop's windows as they
 * stand just after the action.
 */
const contextArg = {
  context: z
    .boolean()
    .default(false)
    .describe(
      "Answer the desktop's windows, and which one has focus, as they stand just after the action — what list_windows would say, without a second call — and, when the focused window is Chromium, the page on screen: its URL, title and the interactive elements visible in it, each with the point to click. Read at once, so a window still opening may not be listed yet. If they cannot be read the action still happened, and the answer says why.",
    ),
};

/**
 * One element of the page in a context, as a line a model reads at a glance:
 * what it is, what it says, and the centre of its box to click.
 *
 * What it says is its text, and its accessible name too when that is
 * something else: two icon buttons both showing "×" differ only in their names
 * ("Close dialog", "Delete project"), and a filled search box's text is what
 * was typed into it, not what it is for. Either alone when the other is empty
 * or the same.
 *
 * Every string the page wrote (role, text, name, href) is a JSON string
 * literal in the line, so a page cannot close a bracket or a quote and write a
 * click of its own: only the tag, which the platform holds to an element
 * name's characters, and the numbers are bare.
 *
 * Undefined for an element that is not one, which is left out rather than
 * guessed at; the platform reads the page strictly, so this is a backstop.
 */
const elementLine = (e: unknown): string | undefined => {
  if (!e || typeof e !== 'object') return undefined;
  const { tag, role, name, text, href, x, y, width, height } = e as Record<string, unknown>;
  if (typeof tag !== 'string' || ![x, y, width, height].every(Number.isInteger)) return undefined;
  const [bx, by, bw, bh] = [x, y, width, height] as number[];
  const kind = typeof role === 'string' && role ? `${tag}[role=${JSON.stringify(role)}]` : tag;
  const said = typeof text === 'string' && text !== '' ? text : undefined;
  const named = typeof name === 'string' && name !== '' ? name : undefined;
  const label = said ?? named;
  const quoted =
    label === undefined
      ? ''
      : ` ${JSON.stringify(label)}${said !== undefined && named !== undefined && named !== said ? ` (name ${JSON.stringify(named)})` : ''}`;
  const to = typeof href === 'string' && href ? ` -> ${JSON.stringify(href)}` : '';
  return `${kind}${quoted} — click ${bx + Math.floor(bw / 2)},${by + Math.floor(bh / 2)} (box ${bx},${by} ${bw}x${bh})${to}`;
};

/**
 * A finished input action's answer, with the context it was asked for.
 *
 * `line` is what the tool says about the action itself; the windows follow it,
 * or the reason the platform gave for not reading them. The action happened
 * either way, so neither is an error. One renderer, so every input tool says
 * it the same way.
 *
 * The platform's `dom` — the page in a focused Chromium — is rendered as
 * `page`, one line per element. When there is none, the platform's reason
 * (`context_error` beside a context: another window focused, Chromium not
 * listening, an older image) is passed through as `page_not_read`.
 */
const withContext = (line: string, res: Record<string, unknown> | undefined): CallToolResult => {
  const ctx = res?.context;
  const why =
    typeof res?.context_error === 'string' && res.context_error ? res.context_error : undefined;
  if (ctx && typeof ctx === 'object') {
    const { dom, ...desktop } = ctx as Record<string, unknown>;
    const out: Record<string, unknown> = { ...desktop };
    if (dom && typeof dom === 'object') {
      const d = dom as Record<string, unknown>;
      out.page = {
        url: d.url,
        title: d.title,
        elements: Array.isArray(d.elements)
          ? d.elements.map(elementLine).filter((l) => l !== undefined)
          : [],
        ...(d.truncated === true ? { truncated: true } : {}),
      };
    } else if (why) {
      out.page_not_read = why;
    }
    return said(`${line} The desktop now:`, out);
  }
  return said(
    `${line} Its windows could not be read (${why ?? 'the platform answered no context'}); screenshot to see the result.`,
  );
};

/**
 * A coordinate pair that is genuinely optional.
 *
 * Leaving both out means "where the pointer already is", which the platform
 * carries all the way down and which is a different request from (0, 0) — the
 * corner of the screen. Said in the description because a model reading
 * `x?: number` will otherwise fill it with a zero to be helpful.
 */
const point = {
  x: z
    .number()
    .int()
    .optional()
    .describe(
      'Leave x and y out to act where the pointer already is. Both or neither — half a coordinate is refused rather than completed with a zero. On a macOS computer that is where a tool last put the pointer, not where a person has since moved it, and it is refused until a tool has: give x and y.',
    ),
  y: z.number().int().optional(),
};

/**
 * A refused capture, and the one other question this tool can ask.
 *
 * The platform's own sentence first and whole — it is the half that says which
 * computer and what state it is in — and the platform's classification with it,
 * since `failed` is what composes both. What this adds is the thing neither can
 * know: that this tool has an argument which asks for something else, and that
 * the something else may be answerable when a new capture is not.
 *
 * Offered as a FALLBACK and not as a promise, which is the whole of the care
 * needed here (Codex review). Two different refusals reach this, and it cannot
 * tell them apart: a computer that is asleep has nothing to capture from, while
 * a computer whose agent is busy for an instant has and will answer the very
 * same call moments later. `fresh: false` only permits the cache — it does not
 * establish that anything is in it — so a sentence guaranteeing a frame sends a
 * caller from a refusal that clears by itself to one that does not clear at all.
 * Hence: the platform's sentence is pointed back at, the fallback is conditional,
 * and what the frame would MEAN is stated, because a saved frame read as the
 * present is a worse answer than no frame.
 *
 * And it promises nothing about the OTHER branch either (Codex review). The
 * platform's classification says the thing in the way can finish; it does not
 * say the computer will then be in a state that can be photographed — a disk
 * still being built clears into a computer that is merely stopped, and the next
 * look is a 400 rather than a picture. So the retry is named as the first thing
 * to try, and the caller is told what it is not.
 */
const cachedFrameOffered = (err: ConflictError, shaped: string[] = []): CallToolResult => {
  const sentence = failed(err)
    .content.map((c) => ('text' in c ? c.text : ''))
    .join('\n');
  // A shaped request has one more condition on the fallback: the saved frame
  // of a suspended computer is a single JPEG that cannot be cropped, scaled,
  // re-encoded as PNG or given a quality, and the platform refuses those on
  // it too. Said here, or fresh: false is advice that meets the same wall.
  //
  // But only where the refusal can BE a suspended computer's. A word that
  // clears by itself (contention, starting) usually comes from a computer that
  // is up, and on one of those fresh: false is served from the frame cache and
  // shaped like any other capture — so telling that caller to drop a crop
  // costs them the crop for nothing. Usually, not always: a suspended
  // computer's saved desktop is read under its lifecycle lock, and a busy lock
  // is contention too ("this computer's saved desktop is being updated"). So a
  // clearing word keeps the sentence where the platform's own sentence speaks
  // of the saved desktop, or of a suspend. The same busy lock is also a resume
  // under way, which ends in a computer that can shape a frame, and the two
  // read alike; hence "while it stays suspended", and the retry named first.
  //
  // "suspend" is there in case the wording moves, not because a screenshot
  // meets it today: a computer part way INTO a suspend has no saved desktop
  // yet, so its screenshot takes the running path and is refused as a busy
  // screen ("this computer's screen is busy with another operation"), which
  // names neither. That one gets no caveat, on purpose: the same sentence is
  // every running computer's busy screen, where the caveat would cost the crop
  // for nothing. It fails safe, as does any rewording: the retry named first
  // reaches the suspended computer and is refused with the caveat, and a
  // shaped fresh: false is refused with shapeRefused's full advice.
  //
  // And conditional even then: `unavailable` is also a computer that is
  // merely stopped, and an unclassified 409 could be anything, so the
  // platform's sentence is what says which it is.
  const suspendedWords = /suspend|saved desktop/i.test(apiErrorMessage(err));
  const without =
    shaped.length && (reasonKind(err.reason) !== 'clears' || suspendedWords)
      ? ` If the sentence above says the computer is suspended or being suspended, or speaks of its saved ` +
        `desktop, its saved frame cannot be shaped while it stays suspended, so fresh: false has to go ` +
        `without ${shaped.join(', ')} as well, or it is refused for that instead.`
      : '';
  return refused(
    `${sentence}\n\nThat was a request for a NEW capture. Read the sentence above before anything else: where ` +
      `it says this is worth another attempt, sending the same call again in a moment is the first thing to ` +
      `try — it is not a promise that the capture then works, since a computer that turns out not to be ` +
      `running needs starting rather than another look. The other option is fresh: false, which asks for the ` +
      `last frame the platform saved rather than a new one and so needs nothing captured; it is refused in ` +
      `the same way when there is no saved frame to serve, so it is a fallback and not a guarantee either.` +
      `${without} ` +
      `Whatever comes back is the screen as it was when that frame was taken and not the screen now: it ` +
      `cannot show the result of anything sent since.`,
  );
};

/**
 * The four things that shape a screenshot besides a width, and whether this
 * call asked for any of them that a suspended computer cannot answer.
 *
 * A suspended computer has one saved JPEG of its desktop, and the platform
 * refuses a crop, a scale, a PNG or a quality on it with 409 `unavailable`
 * (only a width and `format: jpeg` are answered with the saved picture). So
 * this is the question that decides whether `fresh: false` is still a way out.
 */
type Shape = {
  region?: { x: number; y: number; width: number; height: number };
  scale?: number;
  format?: 'png' | 'jpeg';
  quality?: number;
};
const unshapeable = (s: Shape): string[] =>
  [
    s.region && 'region',
    s.scale !== undefined && 'scale',
    s.format === 'png' && 'format: png',
    s.quality !== undefined && 'quality',
  ].filter((v): v is string => typeof v === 'string');

/**
 * A refused request for the saved picture that also asked for a shape.
 *
 * Reached on a 409 `unavailable` to a call with fresh off and a shape, and
 * that is three different computers which this cannot tell apart: a suspended
 * one that has its saved JPEG and refuses to shape it, a suspended one with no
 * saved picture at all (the platform names that before it looks at the shape),
 * and one that is simply not running, which has neither. Dropping the shape is
 * a way out of the first only — offered as such, the second and third would be
 * sent round to a retry that is refused again. So the platform's sentence
 * first, as everywhere, since it is the half that says which of the three this
 * is; then start_computer, which answers all three; then the unshaped retry,
 * under the one condition that makes it worth sending.
 */
const shapeRefused = (err: ConflictError, asked: string[]): CallToolResult => {
  const sentence = failed(err)
    .content.map((c) => ('text' in c ? c.text : ''))
    .join('\n');
  return refused(
    `${sentence}\n\nThis call asked for ${asked.join(', ')}, which only a running computer's screen can ` +
      `answer: a suspended computer keeps at most one JPEG of its desktop, saved when it suspended, and that ` +
      `cannot be cropped, scaled, re-encoded as PNG or given a quality. start_computer is the way to a screen ` +
      `that can be shaped. Only where the sentence above says the computer has its saved desktop picture is ` +
      `there one to fall back on: ask again with fresh: false and without ${asked.join(', ')} for it, which is the screen ` +
      `as it was when the computer suspended and not the screen now. Where it says there is no saved desktop, ` +
      `or that the computer is not running, dropping them is refused the same way and only a start helps.`,
  );
};

/**
 * What the coordinates in a shaped picture mean, as the one sentence a model
 * needs before it clicks on anything in it.
 *
 * A crop or a scale puts the picture in its OWN pixel space, and click, drag
 * and scroll take SCREEN pixels. The mapping is arithmetic the model can do,
 * but only if it is told the numbers, so they are stated rather than implied.
 * A width is turned into its factor here the way the platform turns it: at
 * least 64 pixels, never wider than what is being shrunk.
 */
const shapeNote = (width: number | undefined, s: Shape): string | undefined => {
  const r = s.region;
  const source = r?.width;
  let factor = s.scale;
  if (width !== undefined) {
    factor = source === undefined ? undefined : Math.min(Math.max(width, 64), source) / source;
  }
  if (!r) {
    if (width !== undefined)
      return `(scaled to ${width}px wide — click using full-size coordinates)`;
    if (factor === undefined || factor === 1) return undefined;
    return `(scaled by ${factor}: to click on something in this picture, divide its position by ${factor})`;
  }
  const at = `${r.x},${r.y},${r.width},${r.height}`;
  if (factor === undefined || factor === 1) {
    return `(the region ${at} of the screen: to click on something in this picture, add ${r.x} to its x and ${r.y} to its y)`;
  }
  const f = Number(factor.toPrecision(6));
  return `(the region ${at} of the screen, scaled by ${f}: to click on something in this picture, divide its position by ${f}, then add ${r.x} to x and ${r.y} to y)`;
};

/**
 * What a screenshot that asked for a crop or a scale says when the answer named
 * no capture and no capture size: the computer did not shape it.
 */
const UNSHAPED_NOTE =
  'This computer did not crop or scale the picture: it is the whole screen at full size (macOS computers ignore region, scale, width, format and quality), so its positions are the coordinates click takes, with no offset or division.';

/** The longest settle the screen after an action may ask for, in milliseconds. */
export const MAX_SETTLE_MS = 5000;
/** The platform's settle when none is given, in milliseconds. */
const DEFAULT_SETTLE_MS = 700;

/**
 * `screenshot` and its options, on the input tools whose action can be sent as
 * a batch of one (OPL-7285): the platform answers a batch with the screen after
 * it, so a model that acts and then looks makes one call instead of two.
 *
 * The picture options are the screenshot tool's, with the same bounds, under a
 * `screenshot_` prefix: on a tool that also scrolls or types, a bare `format`
 * or `scale` would read as being about the action.
 *
 * `limit` is the tool's own condition, when it has one: the batch speaks a
 * narrower vocabulary than a single action, so a click needs its point.
 */
const afterArgs = (limit?: string) => ({
  screenshot: z
    .boolean()
    .default(false)
    .describe(
      `Act and look in one call: answer with a fresh picture of the screen after the action, as image content the way the screenshot tool returns one, taken about 0.7 s after the action (settle_ms). It saves the separate screenshot call and costs what the action and a screenshot cost apart. If the picture cannot be taken the action still happened, and the answer says why. On a macOS computer leave out screenshot_width, screenshot_scale, screenshot_quality and screenshot_format: jpeg. There the picture is always the full-size PNG, and giving one of them refuses the whole call with 409 and sends no input.${limit ? ` ${limit}` : ''}`,
    ),
  settle_ms: z
    .number()
    .int()
    .min(0)
    .max(MAX_SETTLE_MS)
    .optional()
    .describe(
      `With screenshot: true, how long to wait after the action before the picture, in milliseconds: 0 to ${MAX_SETTLE_MS}, ${DEFAULT_SETTLE_MS} when not given. A slow application may need longer; a picture taken before it reacted shows the screen as it was.`,
    ),
  screenshot_width: z
    .number()
    .int()
    .min(64)
    .max(3840)
    .optional()
    .describe(
      "With screenshot: true, the screenshot tool's width: scale the picture down to this width. Click coordinates stay the full-size ones. Not with screenshot_scale.",
    ),
  screenshot_scale: z
    .number()
    .gt(0)
    .max(1)
    .optional()
    .describe(
      "With screenshot: true, the screenshot tool's scale: shrink the picture by this factor, greater than 0 and at most 1. Divide a position in it by this before clicking there. Not with screenshot_width.",
    ),
  screenshot_format: z
    .enum(['png', 'jpeg'])
    .optional()
    .describe(
      "With screenshot: true, the screenshot tool's format: png (the default) or jpeg (the default with screenshot_width).",
    ),
  screenshot_quality: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe(
      "With screenshot: true, the screenshot tool's quality: JPEG quality, 1 to 100. A JPEG only: pass screenshot_format: jpeg with it.",
    ),
});

/** What {@link afterArgs} hands a tool. */
type After = {
  screenshot: boolean;
  settle_ms?: number;
  screenshot_width?: number;
  screenshot_scale?: number;
  screenshot_format?: 'png' | 'jpeg';
  screenshot_quality?: number;
};

/**
 * The query the screen after an action is asked with, or the refusal for
 * options that cannot mean anything — made here, as the screenshot tool makes
 * its own, so the answer names this tool's parameters and nothing is sent.
 *
 * Options without the flag are refused rather than ignored: a picture asked for
 * in every way but the one that asks for it is a call that meant to look.
 */
function afterQuery(
  a: After,
): { query: Record<string, string | number | undefined> } | { refusal: string } {
  const options = [
    a.settle_ms !== undefined && 'settle_ms',
    a.screenshot_width !== undefined && 'screenshot_width',
    a.screenshot_scale !== undefined && 'screenshot_scale',
    a.screenshot_format !== undefined && 'screenshot_format',
    a.screenshot_quality !== undefined && 'screenshot_quality',
  ].filter((v): v is string => typeof v === 'string');
  if (!a.screenshot) {
    return {
      refusal: `${options.join(', ')} ${options.length === 1 ? 'applies' : 'apply'} only with screenshot: true. Add screenshot: true to have the answer carry the screen after the action, or leave ${options.length === 1 ? 'it' : 'them'} out. Nothing was sent.`,
    };
  }
  if (a.screenshot_width !== undefined && a.screenshot_scale !== undefined) {
    return {
      refusal:
        'Give screenshot_width or screenshot_scale, not both: each sets the size of the picture. Nothing was sent.',
    };
  }
  const format = a.screenshot_format ?? (a.screenshot_width === undefined ? 'png' : 'jpeg');
  if (a.screenshot_quality !== undefined && format === 'png') {
    return {
      refusal:
        'screenshot_quality applies to a JPEG only, and this picture would be a PNG. Add screenshot_format: jpeg (or drop screenshot_quality). Nothing was sent.',
    };
  }
  return {
    query: {
      screenshot: '1',
      settle_ms: a.settle_ms,
      w: a.screenshot_width,
      scale: a.screenshot_scale,
      format: a.screenshot_format,
      quality: a.screenshot_quality,
    },
  };
}

/** Whether any of {@link afterArgs} was given, so a tool knows to take that path. */
const afterAsked = (a: After): boolean =>
  a.screenshot ||
  a.settle_ms !== undefined ||
  a.screenshot_width !== undefined ||
  a.screenshot_scale !== undefined ||
  a.screenshot_format !== undefined ||
  a.screenshot_quality !== undefined;

/**
 * An input action in the vocabulary a batch takes, or why this one has no
 * spelling there.
 *
 * The platform answers with the screen only on a batch, and a batch holds only
 * the OpenAI computer-use actions: a click needs its point, there is no triple
 * click and no held key, and a scroll is a distance at a point. So each tool
 * that offers `screenshot` says here how its action is spelt in a batch, and a
 * combination with no spelling is refused before anything is sent, naming what
 * to change. Nothing is approximated: a batch that does something other than
 * the call asked for would be a worse answer than a refusal.
 */
type Batched = { action: Record<string, unknown> } | { refusal: string };

const noSpelling = (what: string): Batched => ({
  refusal: `screenshot: true sends the action as a batch of one, and ${what} Or leave screenshot out and take a screenshot after the action. Nothing was sent.`,
});

/** The held keys, as a batch action spells them: left out when there are none. */
const heldKeys = (mods: string[] | undefined) => (mods?.length ? { keys: mods } : {});

/**
 * The platform's answer to a batch that began, told apart from a refusal
 * before anything ran by any field only such an answer has. Generous on
 * purpose: an answer that is a batch's in part is still evidence the action
 * may have run, and is never to be read as a refusal that is safe to resend.
 */
const isBatchAnswer = (body: unknown): body is Record<string, unknown> => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const b = body as Record<string, unknown>;
  return ['completed', 'failed_index', 'results', 'screenshot', 'screenshot_error'].some(
    (field) => field in b,
  );
};

/**
 * Strict base64: what the platform sends, and nothing a lenient decoder would
 * guess at. A single character class and a length check rather than a pattern
 * of groups, which V8 matches by recursion and which overflows the stack on a
 * picture of a few megabytes.
 */
const isBase64 = (data: string): boolean =>
  data.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(data);

/** The capture name the screenshot tool takes back, and nothing else. */
const CAPTURE_NAME = /^[a-f0-9]{16}$/;

function captureSizeOf(value: unknown): { width: number; height: number } | undefined {
  if (typeof value !== 'string' || !/^[1-9]\d{0,8}x[1-9]\d{0,8}$/.test(value)) return undefined;
  const [width, height] = value.split('x').map(Number);
  return { width, height };
}

/**
 * The picture in a batch answer, read, or the sentence saying why there is
 * none. Every check the screenshot tool makes on its bytes is made here too:
 * a raster type it may hand over, real base64, not empty, and no larger than
 * the inline limit.
 */
function batchPicture(body: Record<string, unknown>):
  | {
      bytes: Uint8Array;
      mediaType: string;
      capture?: string;
      captureSize?: { width: number; height: number };
    }
  | { missing: string } {
  const shot = body.screenshot;
  if (shot === undefined || shot === null) {
    const why =
      typeof body.screenshot_error === 'string' && body.screenshot_error.trim()
        ? body.screenshot_error
        : 'the answer carried no picture and did not say why';
    return { missing: `The screen after it could not be taken (${why}).` };
  }
  if (typeof shot !== 'object' || Array.isArray(shot)) {
    return { missing: 'The picture in the answer could not be read.' };
  }
  const { media_type, data, capture, capture_size } = shot as Record<string, unknown>;
  if (typeof media_type !== 'string' || !isInlineImage(media_type)) {
    return {
      missing: `The picture in the answer is typed ${typeof media_type === 'string' ? media_type : 'nothing'}, not one of the image types this can hand over (${[...INLINE_IMAGE_TYPES].join(', ')}), so it was not returned.`,
    };
  }
  if (typeof data !== 'string' || !isBase64(data)) {
    return { missing: 'The picture in the answer is not valid base64, so it was not returned.' };
  }
  const size = (data.length / 4) * 3 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
  if (size === 0) {
    return { missing: 'The picture in the answer is empty, so nothing was returned as one.' };
  }
  if (size > MAX_INLINE_IMAGE_BYTES) {
    return {
      missing: `The picture is ${size} bytes, over the ${MAX_INLINE_IMAGE_BYTES}-byte inline limit. An image cannot be truncated, so it was not returned. Ask for a smaller one next time — screenshot_width (e.g. 1280), screenshot_scale (e.g. 0.5) or screenshot_format: jpeg — or take a screenshot with a width, a scale or a region now.`,
    };
  }
  const named = typeof capture === 'string' && CAPTURE_NAME.test(capture) ? capture : undefined;
  return {
    bytes: Buffer.from(data, 'base64'),
    mediaType: media_type,
    capture: named,
    captureSize: captureSizeOf(capture_size),
  };
}

/**
 * The pixel size a JPEG declares in its start-of-frame header, or undefined
 * when none can be read. Walks the marker segments rather than trusting a
 * fixed offset, since EXIF and JFIF headers vary in length.
 */
export function jpegSize(bytes: Uint8Array): { width: number; height: number } | undefined {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  let i = 2;
  while (i + 4 <= bytes.length) {
    if (bytes[i] !== 0xff) return undefined;
    const marker = bytes[i + 1];
    // Fill bytes before a marker.
    if (marker === 0xff) {
      i++;
      continue;
    }
    // Markers with no length: TEM and RSTn.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    const length = (bytes[i + 2] << 8) | bytes[i + 3];
    if (length < 2) return undefined;
    // SOF0-SOF15, less DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (i + 9 > bytes.length) return undefined;
      const height = (bytes[i + 5] << 8) | bytes[i + 6];
      const width = (bytes[i + 7] << 8) | bytes[i + 8];
      return width && height ? { width, height } : undefined;
    }
    // Start of scan: the frame header comes before it or not at all.
    if (marker === 0xda) return undefined;
    i += 2 + length;
  }
  return undefined;
}

/** The longest text one `type` takes, in characters. */
export const TYPE_TEXT_MAX_CHARS = 400;

/** The platform's words for how a `type` went, as the clause each means. */
const TYPE_MECHANISMS = {
  physical: 'as US-layout key presses',
  unicode: 'by GTK Unicode composition',
  mixed: 'in order, ASCII as key presses and the rest by GTK Unicode composition',
} as const;

export const registerInput: Registrar = (server, session) => {
  const post = (
    computerId: string | undefined,
    body: Record<string, unknown>,
    signal: AbortSignal | undefined,
  ) =>
    session.api
      .with(signal)
      .send('POST', P.computerAction(session.resolve(computerId), 'input'), { body });

  /**
   * An input action that was asked for context: sent with `?context=1`, and
   * read with `json` rather than `post`'s `send`, because the answer is now
   * the point.
   */
  const postForContext = (
    computerId: string | undefined,
    body: Record<string, unknown>,
    signal: AbortSignal | undefined,
  ) =>
    session.api
      .with(signal)
      .json<Record<string, unknown>>(
        'POST',
        P.computerAction(session.resolve(computerId), 'input'),
        { body, query: { context: '1' } },
      );

  /**
   * Send an action that answers nothing of its own, and say `line` — with the
   * desktop after it when `context` asked.
   */
  const act = async (
    computerId: string | undefined,
    body: Record<string, unknown>,
    context: boolean,
    signal: AbortSignal | undefined,
    line: string,
  ): Promise<CallToolResult> => {
    if (!context) {
      await post(computerId, body, signal);
      return said(line);
    }
    return withContext(line, await postForContext(computerId, body, signal));
  };

  /**
   * What a live picture's coordinates mean: its capture name and size, and how
   * a shaped one maps back to the screen. One renderer for the screenshot tool
   * and the picture an input action answers with, so the two say it alike.
   */
  const pictureNote = (
    id: string,
    capture: string | undefined,
    captureSize: { width: number; height: number } | undefined,
    width: number | undefined,
    shape: Shape,
  ): string | undefined => {
    const shaped = shapeNote(width, shape);
    // The response knows this capture's actual geometry. Fall back to the
    // computer record only for older responses and only for the bound
    // computer: session.screen belongs to that machine, not an explicit id.
    const screen = captureSize
      ? `Capture size is ${captureSize.width}x${captureSize.height} pixels before cropping or scaling.`
      : capture
        ? "Original capture size is unavailable. Take a new screenshot before measuring a region; the computer record does not establish this image's dimensions."
        : id === session.current && session.screen
          ? `Screen is ${session.screen}.`
          : '';
    const named =
      capture && captureSize
        ? `Capture: ${capture}. Reuse this name as capture to crop this same frame.`
        : '';
    return [named, screen, shaped].filter(Boolean).join(' ') || undefined;
  };

  /**
   * `result` with the screen after the action added: the picture as image
   * content, with the screenshot tool's note, or the sentence saying why there
   * is none. `done` says whether the action is known to have happened, which
   * decides how a missing picture is put.
   */
  const withPicture = (
    result: CallToolResult,
    body: Record<string, unknown>,
    id: string,
    a: After,
    done: boolean,
  ): CallToolResult => {
    const picture = batchPicture(body);
    if ('missing' in picture) {
      const next = done
        ? 'The action happened all the same; take a screenshot to see the result.'
        : 'Take a screenshot to see where things stand.';
      return {
        ...result,
        content: [...result.content, { type: 'text', text: `${picture.missing} ${next}` }],
      };
    }
    const settle = a.settle_ms ?? DEFAULT_SETTLE_MS;
    const note = pictureNote(id, picture.capture, picture.captureSize, a.screenshot_width, {
      scale: a.screenshot_scale,
      format: a.screenshot_format,
      quality: a.screenshot_quality,
    });
    const shown = image(
      picture.bytes,
      picture.mediaType,
      `The screen ${settle} ms after the action${done ? '' : ' stopped'}:${note ? ` ${note}` : ''}`,
    );
    return { ...result, content: [...result.content, ...shown.content] };
  };

  /**
   * Send the action `spelt` gives as a batch of one with `?screenshot=1`, and
   * say what `lineFor` makes of the action's own result, with the screen after
   * it. The options are checked before the spelling, and both before anything
   * is sent.
   *
   * Sent once, and never again from here: a refusal or a lost answer is
   * reported, not retried, since an action that may have landed must not land
   * twice. A batch that stopped part way is answered at the failure's status
   * with the batch's own result, and that is the one refusal reported here
   * rather than left to `guarded`: the action may have partly happened, and the
   * picture it carries is the quickest way to see whether it did. Every other
   * refusal (an option the platform refuses, a computer that cannot do it, a
   * platform that does not know the option) is the platform's to word, as it
   * is for every other call.
   */
  const actAndLook = async (
    computerId: string | undefined,
    spelt: () => Batched,
    a: After,
    context: boolean,
    signal: AbortSignal | undefined,
    lineFor: (first: Record<string, unknown> | undefined) => string,
  ): Promise<CallToolResult> => {
    const asked = afterQuery(a);
    if ('refusal' in asked) return refused(asked.refusal);
    const batched = spelt();
    if ('refusal' in batched) return refused(batched.refusal);
    const action = batched.action;
    const id = session.resolve(computerId);
    let answer: unknown;
    try {
      // `send`, not `json`: an empty or `null` answer is not a decoding
      // failure here but an answer that confirms nothing, and is said so below.
      answer = await session.api.with(signal).send<unknown>('POST', P.computerAction(id, 'input'), {
        body: [action],
        query: { ...(context ? { context: '1' } : {}), ...asked.query },
      });
    } catch (err) {
      // An answer that came back and could not be read: the action was sent,
      // so its outcome is unknown, which is what the model needs to hear. The
      // body is not quoted.
      if (err instanceof UnreadableBodyError || err instanceof OversizedBodyError) {
        return refused(
          `${err.message}. The action was sent before that answer came back, so whether it happened is unknown: look before sending it again.`,
        );
      }
      if (!(err instanceof APIError)) throw err;
      if (!isBatchAnswer(err.body)) {
        // A server-side failure whose answer is not a batch's — one whose body
        // broke off or was not the platform's, from a proxy in between — says
        // nothing of how far the action got. Said so, rather than left as a
        // bare status. Not where the answer itself says: an origin that was
        // never reached started nothing, and a 503's own advice already says
        // a change may or may not have happened.
        if (
          err.status >= 500 &&
          !(err instanceof OriginUnreachableError) &&
          unavailableAdvice(err) === undefined
        ) {
          return failed(
            err,
            true,
            'the action was sent, and this answer does not say how far it got: it may have happened in full, in part or not at all. Look before sending it again',
          );
        }
        throw err;
      }
      // A batch that stopped part way. Its own advice, in place of the advice
      // for the status or the platform's word: a stopped batch may carry a
      // word that clears (`contention`), and "worth sending again" about an
      // action that may have partly happened is how it lands twice.
      const result = failed(
        err,
        true,
        'this tool sent its action as a batch of one, so the action the sentence counts as 0 is this one. It stopped part way and may have partly happened: look before sending it again, and never send it again blind',
      );
      return withPicture(result, err.body, id, a, false);
    }
    const body: Record<string, unknown> =
      answer && typeof answer === 'object' && !Array.isArray(answer)
        ? (answer as Record<string, unknown>)
        : {};
    const first =
      Array.isArray(body.results) && body.results[0] && typeof body.results[0] === 'object'
        ? (body.results[0] as Record<string, unknown>)
        : undefined;
    // A success status answers a batch that finished. One that says otherwise
    // is reported as the failure it says it is, not as the success its status
    // claims, and not as nothing having happened either.
    if (body.ok === false) {
      const why = typeof body.error === 'string' && body.error.trim() ? body.error : undefined;
      return withPicture(
        refused(
          `The platform answered that the action did not finish${why ? `: ${why}` : '.'} It may have partly happened: look before sending it again.`,
        ),
        body,
        id,
        a,
        false,
      );
    }
    // And a success that does not say the one action completed is not taken
    // as one: an empty or malformed answer is no evidence the action landed,
    // and a model told it did goes on from a screen that never changed.
    if (body.ok !== true || body.completed !== 1) {
      return withPicture(
        refused(
          'The platform answered without confirming that the action completed, so whether it happened is unknown. Look before sending it again.',
        ),
        body,
        id,
        a,
        false,
      );
    }
    const line = lineFor(first);
    return withPicture(context ? withContext(line, body) : said(line), body, id, a, true);
  };

  server.registerTool(
    'screenshot',
    {
      title: 'Screenshot the desktop',
      description:
        'A picture of the screen, returned as an image with its capture name and original size when available. Fresh by default; give capture to crop the earlier frame you measured. Full-size capture pixels are the coordinates click, drag and scroll take; cropped or scaled pictures include a mapping. On a macOS computer the shaping parameters and capture are ignored: the picture is always the whole screen at full size, with no capture name. A saved frame of a suspended computer (served with fresh: false) is labelled as one: a downscaled picture of the screen as it was, not in click coordinates.',
      inputSchema: {
        ...idArg,
        width: z
          .number()
          .int()
          .min(64)
          .max(3840)
          .optional()
          .describe(
            'Scale the image down to this width before returning it. The coordinates you click with are still the full-size ones, so only use this to save context, and do your pointing on a full-size frame. Ignored on macOS computers, which return the whole screen at full size.',
          ),
        fresh: z
          .boolean()
          .optional()
          .describe(
            'Skip the platform\'s frame cache, which serves any capture under 1.5s old — up to 30s old while the computer is busy with another operation. True by default unless capture is given; fresh: true and capture cannot be combined. After a click, a cached frame can predate the action entirely. A new capture needs a computer that is awake, so on a suspended one this is refused rather than answered — pass false without capture to ask for the last saved frame instead, which is refused in turn when there is no saved frame to serve. A saved frame answers "what was on the screen" and cannot answer "did my click land".',
          ),
        capture: z
          .string()
          .regex(/^[a-f0-9]{16}$/)
          .optional()
          .describe(
            'Reuse the capture name returned by an earlier screenshot of this computer, so a region is cut from the frame it was measured on. Omit fresh or set it to false. If the capture is no longer held, take a new screenshot without capture and remeasure the region; never reuse the old crop on an unseen frame. Ignored on macOS computers, which return the whole screen at full size.',
          ),
        region: z
          .strictObject({
            x: z.number().int().min(0),
            y: z.number().int().min(0),
            width: z.number().int().min(1),
            height: z.number().int().min(1),
          })
          .optional()
          .describe(
            "Crop to this rectangle of the capture. x, y, width and height are full-size capture pixels, measured before any scaling; use the returned capture size, which can differ from the computer record's resolution. Give capture to pin the crop to the frame you measured. A region outside it is refused rather than clipped. The picture that comes back starts at (0, 0), so add x and y to a position in it before clicking there. Ignored on macOS computers, which return the whole screen at full size.",
          ),
        scale: z
          .number()
          .gt(0)
          .max(1)
          .optional()
          .describe(
            'Shrink the picture by this factor, greater than 0 and at most 1: 0.5 halves both sides, a quarter of the pixels. Not with width. Divide a position in the smaller picture by this before clicking there. Ignored on macOS computers, which return the whole screen at full size.',
          ),
        format: z
          .enum(['png', 'jpeg'])
          .optional()
          .describe(
            'png (the default) or jpeg (the default with width). A JPEG is much smaller for the same picture.',
          ),
        quality: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe(
            'JPEG quality, 1 to 100 (72 when not given). A JPEG only: pass format: jpeg with it.',
          ),
      },
      annotations: { readOnlyHint: true },
    },
    ({ computer_id, width, fresh, capture, region, scale, format, quality }, extra) =>
      guarded(async () => {
        const shape: Shape = { region, scale, format, quality };
        // The refusals the platform would make that are knowable from the
        // arguments alone, made here so the answer names this tool's own
        // parameters and costs no round trip. Everything else about a shape —
        // chiefly whether a region fits the screen — is the platform's to say.
        if (capture !== undefined && fresh === true) {
          return refused(
            'Give capture or fresh: true, not both: capture reuses an earlier frame. Omit fresh to pin this screenshot. Nothing was sent.',
          );
        }
        const takeFresh = fresh ?? capture === undefined;
        if (width !== undefined && scale !== undefined) {
          return refused(
            'Give width or scale, not both: each sets the size of the picture. Nothing was sent.',
          );
        }
        if (quality !== undefined && (format ?? (width === undefined ? 'png' : 'jpeg')) === 'png') {
          return refused(
            'quality applies to a JPEG only, and this picture would be a PNG. Add format: jpeg (or drop quality). Nothing was sent.',
          );
        }
        const id = session.resolve(computer_id);
        let shot: Awaited<ReturnType<typeof session.api.bytes>>;
        try {
          shot = await session.api.with(extra.signal).bytes(
            'GET',
            P.computerAction(id, 'screenshot'),
            {
              query: {
                w: width,
                fresh: takeFresh ? 1 : undefined,
                capture,
                region: region && `${region.x},${region.y},${region.width},${region.height}`,
                scale,
                format,
                quality,
              },
            },
            MAX_INLINE_IMAGE_BYTES,
          );
        } catch (err) {
          // A pinned request must never become an unpinned/saved-frame retry.
          if (capture !== undefined) {
            if (err instanceof ConflictError && err.reason === 'stale_capture') {
              const result = failed(err);
              result.content.push({
                type: 'text',
                text: 'That capture is no longer held. Take a new screenshot without capture or region, then remeasure the region on that image and use its new capture name. Do not apply the old crop to an unseen frame.',
              });
              return result;
            }
            throw err;
          }
          // The refusal whose next step is a PARAMETER, caught here for the
          // reason `backgroundFull` is caught in exec: the answer names one of
          // this tool's own arguments, and the error classes are shared with
          // every embedder and with two other clients.
          //
          // Only when this call asked for a capture, which is the only way the
          // refusal can be about asking for one. A model that meets a bare 409
          // here has nothing to try, and the thing it does instead is ask again
          // — a loop over a computer that cannot answer it.
          //
          // And a shaped picture: a suspended computer refuses a crop, a scale,
          // a PNG or a quality even with fresh off, so offering fresh: false
          // alone would send the caller into the same wall. Checked first, and
          // for fresh too, since the platform names the capture before the
          // shape and the shape would be the next refusal.
          const asked = unshapeable(shape);
          if (
            err instanceof ConflictError &&
            asked.length > 0 &&
            (takeFresh || err.reason === 'unavailable')
          ) {
            return takeFresh ? cachedFrameOffered(err, asked) : shapeRefused(err, asked);
          }
          if (takeFresh && err instanceof ConflictError) return cachedFrameOffered(err);
          throw err;
        }
        // The bound `read_file` observes, observed here too. A 3840x2160 capture
        // of a dense screen is the case it exists for: refused with its size and
        // the parameter that fixes it, rather than turned into ~85 MB of base64
        // in a context that then has room for nothing else.
        if (shot.truncated) {
          const size =
            shot.totalBytes === undefined ? `more than ${shot.bytes.length}` : shot.totalBytes;
          // Every argument that makes the picture smaller, not only the
          // oldest: a crop is often the better answer (the part of the screen
          // in question, at full detail), and a JPEG shrinks a dense screen
          // several times over at the same size. The note on the picture that
          // comes back says how its positions map to the screen, so this does
          // not have to.
          return refused(
            `That screenshot is ${size} bytes, over the ${MAX_INLINE_IMAGE_BYTES}-byte inline limit. An image cannot be truncated, so nothing was returned. Ask again for a smaller picture: a width (e.g. width: 1280) or a scale (e.g. scale: 0.5), format: jpeg, or a region of the screen — any of them, or a region with one of the others. The note on the picture that comes back says how its positions map to the screen click takes.`,
          );
        }
        if (shot.bytes.length === 0) {
          return refused(
            `That screenshot came back empty (${shot.contentType}). Nothing was returned rather than passing zero bytes off as a picture.`,
          );
        }
        // What came back has to actually be an image. A captive portal or a
        // misconfigured proxy answering 200 with an HTML page is the case this
        // exists for: without it that page is handed over as image content
        // typed `text/html`, and the model is left staring at a picture that
        // will not decode with nothing saying why.
        //
        // The RASTER allowlist, not `startsWith('image/')`, which is what
        // read_file has always used and what this path should have used with
        // it. `image/*` admits `image/svg+xml` — XML, which a client that
        // renders inline image content can be made to execute script from. The
        // interloper this check exists to catch is precisely the party that
        // would choose that type, so the loose spelling was widest open in the
        // one case it was written for.
        if (!isInlineImage(shot.contentType)) {
          return refused(
            `That screenshot came back as ${shot.contentType}, not one of the image types this can hand over (${[...INLINE_IMAGE_TYPES].join(', ')}) — ${shot.bytes.length} bytes. Something between here and the guest answered in place of the capture; nothing was returned rather than passing it off as a picture.`,
          );
        }
        if (
          capture !== undefined &&
          shot.capture === undefined &&
          shot.captureSize === undefined &&
          shot.frame !== 'suspended'
        ) {
          // No capture headers at all: a computer that does not pin crops. A
          // macOS computer ignores capture and answers with the whole screen.
          return refused(
            'The screenshot response did not confirm the requested capture: this computer does not support pinned crops (macOS computers ignore capture and region and return the whole screen, with no capture name). Nothing was returned. Take a plain screenshot without capture and point on it directly.',
          );
        }
        if (
          capture !== undefined &&
          (shot.capture !== capture || !shot.captureSize || shot.frame === 'suspended')
        ) {
          return refused(
            'The screenshot response did not confirm the requested live capture and its original size. Nothing was returned. Take a new screenshot without capture or region, then remeasure the region and use its new capture name.',
          );
        }
        // A suspended computer answers fresh: false with the JPEG it saved
        // when it suspended (OPL-5323), labelled X-GC-Frame: suspended. It is
        // downscaled and old, so neither the screen size nor a shape note
        // describes it, and saying "Screen is WxH" beside it invites a click
        // at coordinates that mean nothing.
        if (shot.frame === 'suspended') {
          const size = jpegSize(shot.bytes);
          return image(
            shot.bytes,
            shot.contentType,
            `A SAVED FRAME of suspended computer ${id}${size ? `, ${size.width}x${size.height} pixels` : ''}: the screen as it was when it suspended, not the live screen, and not in the coordinates click takes. start_computer resumes it; screenshot again after that before pointing at anything.`,
          );
        }
        // No capture name and no capture size, on a picture that asked to be
        // cropped or scaled: a computer that did not shape it. A macOS computer
        // reads none of the shaping parameters and answers with the whole
        // screen, so no offset or divisor applies to its positions.
        if (
          shot.capture === undefined &&
          shot.captureSize === undefined &&
          (region !== undefined || scale !== undefined || width !== undefined)
        ) {
          return image(shot.bytes, shot.contentType, UNSHAPED_NOTE);
        }
        return image(
          shot.bytes,
          shot.contentType,
          pictureNote(id, shot.capture, shot.captureSize, width, shape),
        );
      }),
  );

  server.registerTool(
    'click',
    {
      title: 'Click',
      description:
        'Click the mouse. Left button once by default. The desktop does not report back on its own: look afterwards to see what happened — with screenshot: true to act and look in one call (the picture is taken about 0.7 s after the click), or with a screenshot.',
      inputSchema: {
        ...idArg,
        ...point,
        button: z.enum(['left', 'right', 'middle']).default('left'),
        count: z
          .number()
          .int()
          .min(1)
          .max(P.MAX_CLICK_COUNT)
          .default(1)
          .describe(
            `How many clicks, 1 to ${P.MAX_CLICK_COUNT}: 2 is a double click and 3 a triple click, on any button. The presses are paced as a double click's are, so the desktop sees one multi-click. On a macOS computer only a left double click (2) and a left triple click (3) are multi-clicks: any other count above 1 is ignored there and clicks once.`,
          ),
        ...contextArg,
        modifiers,
        ...afterArgs(
          'Needs x and y, and a single click of any button or a left double click: other counts are refused with it.',
        ),
      },
    },
    ({ computer_id, x, y, button, count, context, modifiers: mods, ...after }, extra) =>
      guarded(async () => {
        const { action, repeat } = clickAction(button, count);
        const body = P.clickBody(action, x, y, mods ?? [], repeat);
        const where = x === undefined ? 'where the pointer was' : `at ${x},${y}`;
        const did = repeat === undefined ? action : `${action} x${repeat}`;
        const once =
          repeat === undefined ? '' : ' (A macOS computer ignores this count and clicks once.)';
        if (afterAsked(after)) {
          return actAndLook(
            computer_id,
            () => clickBatched(button, count, x, y, mods),
            after,
            context,
            extra.signal,
            () => `${did} ${where}.`,
          );
        }
        if (!context) {
          await post(computer_id, body, extra.signal);
          return said(`${did} ${where}.${once} Screenshot to see the result.`);
        }
        return withContext(
          `${did} ${where}.${once}`,
          await postForContext(computer_id, body, extra.signal),
        );
      }),
  );

  server.registerTool(
    'type_text',
    {
      title: 'Type text',
      description:
        'Type a string into whatever has keyboard focus: literal text, 1 to 400 characters. For Enter, Tab or a shortcut, use press_key. Plain ASCII is typed as US-layout key events, about 12 ms a character, so 400 characters take about five seconds. Text containing any other character — accents, CJK, emoji — is typed WHOLE and in order by one guest helper: its ASCII as the same key presses and the rest by GTK Unicode composition. That works in Chromium (GTK3) and Xfce Terminal on a Linux X11 desktop; Firefox, GTK4 apps, native Wayland apps and Windows are unsupported for non-ASCII text, and such text is checked and refused before any key is pressed. On a macOS computer typing is ASCII only: printable ASCII, newline and tab; any other character (an accent, an emoji, a carriage return) refuses the whole request before anything is typed, and paste_text is not available there. Tab and newline are sent as keys and CRLF as one Return; a bare CR and other control characters are refused. The answer says which way it was typed. It confirms the keys were sent, not that the application accepted them: look before relying on it — screenshot: true acts and looks in one call (the picture is taken about 0.7 s after the typing ends), or take a screenshot. For longer text, or non-ASCII text in an application this cannot type into, paste_text puts it on the clipboard and pastes it in one step (not on macOS).',
      inputSchema: {
        ...idArg,
        text: z
          .string()
          .min(1, 'text must not be empty')
          .refine((t) => [...t].length <= TYPE_TEXT_MAX_CHARS, {
            message: `text must be at most ${TYPE_TEXT_MAX_CHARS} characters; type longer text in pieces, or write it to a file`,
          })
          .describe(
            `The characters to type, at most ${TYPE_TEXT_MAX_CHARS}. Longer text goes in several calls, or through write_file or write_clipboard (a macOS computer refuses both).`,
          ),
        ...contextArg,
        ...afterArgs(),
      },
    },
    ({ computer_id, text, context, ...after }, extra) =>
      guarded(async () => {
        const body = P.typeBody(text);
        // Code points, not `.length`. A string's length is its UTF-16 code
        // units, so an emoji is two and "Typed 2 character(s)" is a number this
        // server made up about a single keystroke's worth of text — a number a
        // model may repeat to whoever asked. The neighbours here already count
        // in the unit that means something rather than in units of storage:
        // `hasUnpairedSurrogate` works in code points and `clipboardBody`
        // accounts in bytes.
        const typed = [...text].length;
        // How it was typed (OPL-4996), when the platform said so in a word this
        // version knows. An unknown word, or none, says nothing rather than
        // being guessed at. A batch says it in the action's own result.
        const typedLine = (answer: unknown, look: string) => {
          const mechanism =
            answer && typeof answer === 'object'
              ? (answer as { mechanism?: unknown }).mechanism
              : undefined;
          const how =
            typeof mechanism === 'string' && Object.hasOwn(TYPE_MECHANISMS, mechanism)
              ? ` ${TYPE_MECHANISMS[mechanism as keyof typeof TYPE_MECHANISMS]}`
              : '';
          return `Typed ${typed} character(s)${how}. That confirms the keys were sent, not that the application accepted the text: ${look}`;
        };
        if (afterAsked(after)) {
          return actAndLook(
            computer_id,
            () => ({ action: { type: 'type', text } }),
            after,
            context,
            extra.signal,
            (first) => typedLine(first, 'check the picture before relying on it.'),
          );
        }
        const answer = context
          ? await postForContext(computer_id, body, extra.signal)
          : await post(computer_id, body, extra.signal);
        const line = typedLine(answer, 'check with a screenshot before relying on it.');
        return context
          ? withContext(line, answer as Record<string, unknown> | undefined)
          : said(line);
      }),
  );

  server.registerTool(
    'paste_text',
    {
      title: 'Paste text',
      description: `Put text on the desktop clipboard and press the paste shortcut, as one step: the fast way to insert up to ${P.MAX_PASTE_BYTES} bytes of UTF-8, including accents, CJK and emoji, into whatever has focus. Not available on a macOS computer, which refuses it as unsupported. A Linux image needs its desktop's clipboard tool (xclip on X11, wl-clipboard on Wayland), and one without it is refused. On a Windows computer the clipboard write runs in the signed-in desktop session, and a session too busy or too freshly signed in to run it in time answers a 409 that names no reason; that one may clear, so retry it a bounded number of times rather than looping. The paste REPLACES the clipboard and leaves the text there — after pasting a secret, clear it with write_clipboard and text "". A success means the clipboard write and the shortcut were delivered, not that the application inserted the text (a paste-disabled field ignores it): check with a screenshot. An interrupted call may already have pasted, so look before sending it again, and do not fall back to type_text without looking.`,
      inputSchema: {
        ...idArg,
        text: z
          .string()
          .min(1, 'text must not be empty')
          .describe(`The text to paste: 1 to ${P.MAX_PASTE_BYTES} bytes of UTF-8, no NUL.`),
        shortcut: z
          .enum(P.PASTE_SHORTCUTS)
          .optional()
          .describe(
            '"ctrl+v" (the default) or "ctrl+shift+v", which terminals need. Shift+Insert is not offered: it can paste the separate primary selection instead.',
          ),
        ...contextArg,
      },
    },
    ({ computer_id, text, shortcut, context }, extra) =>
      guarded(() =>
        act(
          computer_id,
          P.pasteBody(text, shortcut),
          context,
          extra.signal,
          `Pasted ${[...text].length} character(s) with ${shortcut ?? 'ctrl+v'}. The text is still on the clipboard. That confirms the paste was sent, not that the application accepted it: check with a screenshot before relying on it.`,
        ),
      ),
  );

  server.registerTool(
    'press_key',
    {
      title: 'Press a key or a chord',
      description:
        'Press named keys — "Return", "Tab", "Escape", "Page_Down", or a chord like ["ctrl","c"]. X keysym names, so "Return" rather than "Enter". screenshot: true acts and looks in one call: the picture is taken about 0.7 s after the keys.',
      inputSchema: {
        ...idArg,
        keys: z
          .array(z.string().trim().min(1, 'Key names must not be empty.'))
          .min(1)
          .describe('One key, or several for a chord pressed together.'),
        hold_seconds: z
          .number()
          .positive()
          .max(30)
          .optional()
          .describe(
            'Hold the keys down this many seconds instead of tapping them: at most 30, and at most 10 on a macOS computer, which refuses a longer hold with a 400 and presses nothing.',
          ),
        ...contextArg,
        ...afterArgs('Not with hold_seconds: a held key is refused with it.'),
      },
    },
    ({ computer_id, keys, hold_seconds, context, ...after }, extra) =>
      guarded(() => {
        const body = P.keyBody(keys, hold_seconds);
        if (afterAsked(after)) {
          return actAndLook(
            computer_id,
            () =>
              hold_seconds === undefined
                ? { action: { type: 'keypress', keys } }
                : noSpelling('a batch has no held key: leave hold_seconds out to tap the keys.'),
            after,
            context,
            extra.signal,
            () => `Pressed ${keys.join('+')}.`,
          );
        }
        return act(
          computer_id,
          body,
          context,
          extra.signal,
          hold_seconds
            ? `Held ${keys.join('+')} for ${hold_seconds}s.`
            : `Pressed ${keys.join('+')}.`,
        );
      }),
  );

  server.registerTool(
    'scroll',
    {
      title: 'Scroll',
      description:
        'Turn the wheel. With no coordinate it scrolls whatever is under the pointer (on a macOS computer that is where a tool last put it, not where a person has since moved it, and it is refused until a tool has: give x and y); with one it scrolls what is at that point. screenshot: true acts and looks in one call: the picture is taken about 0.7 s after the scroll.',
      inputSchema: {
        ...idArg,
        direction: z.enum(P.SCROLL_DIRECTIONS),
        amount: z.number().int().min(1).max(50).default(3).describe('Wheel clicks.'),
        ...point,
        modifiers,
        ...contextArg,
        ...afterArgs(
          'Needs x and y, the point to scroll at; with modifiers, the keys are held while the pointer moves there too.',
        ),
      },
    },
    ({ computer_id, direction, amount, x, y, modifiers: mods, context, ...after }, extra) =>
      guarded(() => {
        const body = P.scrollBody({ direction, amount, x, y, modifiers: mods });
        const line = `Scrolled ${direction} by ${amount}.`;
        if (afterAsked(after)) {
          return actAndLook(
            computer_id,
            () => scrollBatched(direction, amount, x, y, mods),
            after,
            context,
            extra.signal,
            () => line,
          );
        }
        return act(computer_id, body, context, extra.signal, line);
      }),
  );

  server.registerTool(
    'drag',
    {
      title: 'Drag',
      description:
        'Press, move and release as one gesture — for selecting text, moving a file, or dragging a slider. Not the same as two clicks. modifiers holds keys down for the whole gesture, e.g. ["shift"] to extend a selection. screenshot: true acts and looks in one call: the picture is taken about 0.7 s after the release.',
      inputSchema: {
        ...idArg,
        to_x: z.number().int(),
        to_y: z.number().int(),
        from_x: z
          .number()
          .int()
          .optional()
          .describe(
            'Where to start. Both from_x and from_y, or neither — half of an origin is refused rather than ignored.',
          ),
        from_y: z.number().int().optional(),
        modifiers,
        ...contextArg,
        ...afterArgs(
          'Needs from_x and from_y: a drag from where the pointer is is refused with it.',
        ),
      },
    },
    ({ computer_id, to_x, to_y, from_x, from_y, modifiers: mods, context, ...after }, extra) =>
      guarded(() => {
        const body = P.dragBody(to_x, to_y, from_x, from_y, mods ?? []);
        const from = from_x === undefined ? 'the pointer' : `${from_x},${from_y}`;
        const held = mods?.length ? ` holding ${mods.join('+')}` : '';
        const line = `Dragged from ${from} to ${to_x},${to_y}${held}.`;
        if (afterAsked(after)) {
          return actAndLook(
            computer_id,
            () =>
              from_x === undefined || from_y === undefined
                ? noSpelling(
                    'a batch has no drag from "where the pointer is": give from_x and from_y.',
                  )
                : {
                    action: {
                      type: 'drag',
                      path: [
                        { x: from_x, y: from_y },
                        { x: to_x, y: to_y },
                      ],
                      ...heldKeys(mods),
                    },
                  },
            after,
            context,
            extra.signal,
            () => line,
          );
        }
        return act(computer_id, body, context, extra.signal, line);
      }),
  );

  server.registerTool(
    'move_mouse',
    {
      title: 'Move the pointer',
      description:
        'Move the pointer without clicking — for hovering over a menu or a tooltip. screenshot: true acts and looks in one call: the picture is taken about 0.7 s after the move, time for a tooltip to show.',
      inputSchema: {
        ...idArg,
        x: z.number().int(),
        y: z.number().int(),
        ...contextArg,
        ...afterArgs(),
      },
    },
    ({ computer_id, x, y, context, ...after }, extra) =>
      guarded(() => {
        const line = `Pointer at ${x},${y}.`;
        if (afterAsked(after)) {
          return actAndLook(
            computer_id,
            () => ({ action: { type: 'move', x, y } }),
            after,
            context,
            extra.signal,
            () => line,
          );
        }
        return act(computer_id, P.pointerBody('mouse_move', x, y), context, extra.signal, line);
      }),
  );

  server.registerTool(
    'mouse_button',
    {
      title: 'Hold or release the mouse button',
      description:
        'The two halves of a click, for gestures drag cannot express — a lasso across several stops, or a press held while the keyboard is used.',
      inputSchema: {
        ...idArg,
        state: z.enum(['down', 'up']),
        ...point,
        ...contextArg,
      },
    },
    ({ computer_id, state, x, y, context }, extra) =>
      guarded(() =>
        act(
          computer_id,
          P.buttonBody(`left_mouse_${state}`, x, y),
          context,
          extra.signal,
          `Left button ${state}${x === undefined ? '' : ` at ${x},${y}`}.`,
        ),
      ),
  );

  server.registerTool(
    'cursor_position',
    {
      title: 'Where is the pointer',
      description:
        'Where the pointer was last put. `known` is false on a computer nothing has moved it on yet — the guest cannot be asked, so there is no coordinate to report and a confident 0,0 would be a wrong answer dressed as a right one. This reads a coordinate but reaches the computer to do it: a suspended one is resumed to answer, and that resume consumes running capacity. read_clipboard, by contrast, refuses a suspended computer rather than starting it.',
      inputSchema: { ...idArg },
      // Deliberately not readOnlyHint, for the reason exec_poll is not. It reads
      // as one — nothing is created, nothing is destroyed, and the answer is a
      // coordinate — but it POSTs the input drive route, which resumes a
      // suspended computer and consumes running capacity, as write_clipboard's
      // description says in as many words. Clients treat the hint as licence to
      // call without asking, so the annotation is what decides whether anyone is
      // asked before a read starts a machine. `screenshot` above keeps its hint
      // because it is a GET and does no such thing.
      //
      // The other two flags are set rather than left to default, because both
      // defaults are wrong once readOnlyHint is false: the spec defaults
      // destructiveHint to TRUE and idempotentHint to FALSE. Dropping the
      // object outright would trade an under-warning for an over-warning — a
      // host asking whether it may perform destructive updates in order to read
      // a pointer coordinate — and would tell a host not to retry a read it can
      // safely retry. `create_computer` sets destructiveHint for this reason,
      // and idempotentHint is set deliberately in computers.ts, snapshots.ts
      // and templates.ts.
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    ({ computer_id }, extra) =>
      guarded(async () =>
        // `json`, not the shared `post`: every other action here throws away
        // the answer, but this one IS the answer. `send` may legitimately
        // resolve to undefined, and `JSON.stringify(undefined)` is undefined
        // rather than a string — which is `{ type: 'text', text: undefined }`,
        // an invalid result the client rejects for the whole call while naming
        // nothing. A route that must answer says so by using `json`.
        json(
          await session.api
            .with(extra.signal)
            .json('POST', P.computerAction(session.resolve(computer_id), 'input'), {
              body: P.cursorBody(),
            }),
        ),
      ),
  );

  server.registerTool(
    'wait',
    {
      title: 'Wait',
      description:
        'Pause before looking again — for a page that is still painting or an application that is still starting. Capped at 30 seconds, because a wait here is a held HTTP request and a longer one would not return, it would fail.',
      inputSchema: {
        ...idArg,
        seconds: z.number().positive().max(30).default(2),
        ...contextArg,
      },
    },
    ({ computer_id, seconds, context }, extra) =>
      guarded(() =>
        act(computer_id, P.waitBody(seconds), context, extra.signal, `Waited ${seconds}s.`),
      ),
  );
};

/**
 * The platform's verb for a button and a repeat count, and the `count` to send
 * with it. A left double or triple click keeps the verb the platform has always
 * had for it; every other repeat is the button's own click with a `count`
 * (OPL-5472), which is what lets a right or middle button repeat at all.
 */
function clickAction(button: string, count: number): { action: string; repeat?: number } {
  if (button === 'left' && count === 2) return { action: 'double_click' };
  if (button === 'left' && count === 3) return { action: 'triple_click' };
  return count === 1 ? { action: `${button}_click` } : { action: `${button}_click`, repeat: count };
}

/**
 * A click as a batch spells it: a single click of any button (the middle one
 * is the batch's `wheel`), or a left double click, always at a point. A batch
 * has no click "where the pointer is" and no other repeat.
 */
function clickBatched(
  button: 'left' | 'right' | 'middle',
  count: number,
  x: number | undefined,
  y: number | undefined,
  mods: string[] | undefined,
): Batched {
  if (x === undefined || y === undefined) {
    return noSpelling(
      'a batch has no click "where the pointer is": give x and y (cursor_position says where the pointer was last put).',
    );
  }
  if (count === 1) {
    return {
      action: {
        type: 'click',
        button: button === 'middle' ? 'wheel' : button,
        x,
        y,
        ...heldKeys(mods),
      },
    };
  }
  if (button === 'left' && count === 2) {
    return { action: { type: 'double_click', x, y, ...heldKeys(mods) } };
  }
  return noSpelling(
    `a batch has a single click of any button and a left double click, not ${button === 'left' ? `${count} left clicks` : `${count} ${button} clicks`}.`,
  );
}

/**
 * A scroll as a batch spells it: a distance at a point, a hundred pixels to a
 * wheel notch, which the platform turns back into exactly `amount` notches.
 * Down and right are positive.
 */
function scrollBatched(
  direction: P.ScrollDirection,
  amount: number,
  x: number | undefined,
  y: number | undefined,
  mods: string[] | undefined,
): Batched {
  if (x === undefined || y === undefined) {
    return noSpelling(
      'a batch has no scroll "where the pointer is": give x and y, the point to scroll at.',
    );
  }
  const pixels = amount * 100;
  return {
    action: {
      type: 'scroll',
      x,
      y,
      scroll_x: direction === 'right' ? pixels : direction === 'left' ? -pixels : 0,
      scroll_y: direction === 'down' ? pixels : direction === 'up' ? -pixels : 0,
      ...heldKeys(mods),
    },
  };
}
