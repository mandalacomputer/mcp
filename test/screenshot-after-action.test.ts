/**
 * `screenshot: true` on the input tools (OPL-7285): the action sent as a batch
 * of one, answered with the screen after it.
 *
 * Three things are held here. With the flag off, every input tool sends
 * exactly what it sent before, byte for byte. With it on, the action is sent
 * once, in the batch vocabulary, with the picture's options in the query. And
 * every answer the platform can give is reported for what it is: a picture, a
 * picture that could not be taken beside an action that happened, an action
 * that failed with or without a picture, and a refusal before anything ran.
 */

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAX_INLINE_IMAGE_BYTES } from '../src/format.js';
import { BASE, connect, installFakePlatform } from './harness.js';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const PNG_B64 = PNG.toString('base64');

const textOf = (res: CallToolResult) =>
  res.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
const imagesOf = (res: CallToolResult) =>
  res.content.filter((c): c is Extract<typeof c, { type: 'image' }> => c.type === 'image');

type Sent = { url: string; body: string | undefined };

/**
 * Answer every input call with `answer` (or the default batch answer with a
 * picture), and keep the raw URL and body string of each, which is what
 * "byte for byte" is about.
 */
function stubInput(answer?: () => Response) {
  const sent: Sent[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/input')) {
      sent.push({ url, body: typeof init?.body === 'string' ? init.body : undefined });
      if (answer) return answer();
      const query = new URL(url).searchParams;
      if (query.get('screenshot') === '1') {
        return Response.json({
          ok: true,
          completed: 1,
          results: [{ ok: true }],
          screenshot: {
            media_type: 'image/png',
            data: PNG_B64,
            capture: '0123456789abcdef',
            capture_size: '1280x800',
          },
        });
      }
      return Response.json({ ok: true });
    }
    return real(input as never, init);
  }) as typeof fetch;
  return {
    sent,
    restore: () => {
      globalThis.fetch = real;
    },
  };
}

const INPUT_URL = `${BASE}/computers/vm-1/input`;

describe('screenshot after an input action', () => {
  let platform: ReturnType<typeof installFakePlatform>;
  beforeEach(() => {
    platform = installFakePlatform();
  });
  afterEach(() => platform.restore());

  async function run(tool: string, args: Record<string, unknown>, answer?: () => Response) {
    const stub = stubInput(answer);
    try {
      const { call, close } = await connect();
      const res = await call(tool, args);
      await close();
      return { res, sent: stub.sent };
    } finally {
      stub.restore();
    }
  }

  // What each tool sent before this change, as the exact string on the wire.
  const UNCHANGED: [string, Record<string, unknown>, string][] = [
    ['click', { x: 10, y: 20 }, '{"action":"left_click","x":10,"y":20}'],
    [
      'click',
      { button: 'left', count: 2, x: 1, y: 2, modifiers: ['shift'] },
      '{"action":"double_click","x":1,"y":2,"text":"shift"}',
    ],
    ['type_text', { text: 'hi' }, '{"action":"type","text":"hi"}'],
    ['press_key', { keys: ['ctrl', 'c'] }, '{"action":"key","keys":["ctrl","c"]}'],
    [
      'scroll',
      { direction: 'down', x: 5, y: 6 },
      '{"action":"scroll","scroll_direction":"down","amount":3,"coordinate":[5,6]}',
    ],
    ['scroll', { direction: 'up' }, '{"action":"scroll","scroll_direction":"up","amount":3}'],
    [
      'drag',
      { to_x: 5, to_y: 6, from_x: 1, from_y: 2 },
      '{"action":"left_click_drag","coordinate":[5,6],"start_coordinate":[1,2]}',
    ],
    ['move_mouse', { x: 3, y: 4 }, '{"action":"mouse_move","x":3,"y":4}'],
  ];

  describe('with the flag off', () => {
    it.each(UNCHANGED)('%s %j sends one action and no query', async (tool, args, wire) => {
      for (const flag of [{}, { screenshot: false }]) {
        const { res, sent } = await run(tool, { ...args, ...flag });
        expect(res.isError).toBeFalsy();
        expect(sent).toEqual([{ url: INPUT_URL, body: wire }]);
        expect(imagesOf(res)).toEqual([]);
      }
    });
  });

  describe('with the flag on', () => {
    const BATCHED: [string, Record<string, unknown>, unknown][] = [
      ['click', { x: 10, y: 20 }, { type: 'click', button: 'left', x: 10, y: 20 }],
      ['click', { x: 1, y: 2, button: 'right' }, { type: 'click', button: 'right', x: 1, y: 2 }],
      ['click', { x: 1, y: 2, button: 'middle' }, { type: 'click', button: 'wheel', x: 1, y: 2 }],
      [
        'click',
        { x: 1, y: 2, count: 2, modifiers: ['ctrl', 'shift'] },
        { type: 'double_click', x: 1, y: 2, keys: ['ctrl', 'shift'] },
      ],
      ['type_text', { text: 'héllo' }, { type: 'type', text: 'héllo' }],
      ['press_key', { keys: ['Return'] }, { type: 'keypress', keys: ['Return'] }],
      [
        'scroll',
        { direction: 'down', amount: 2, x: 5, y: 6 },
        { type: 'scroll', x: 5, y: 6, scroll_x: 0, scroll_y: 200 },
      ],
      [
        'scroll',
        { direction: 'up', x: 5, y: 6, modifiers: ['ctrl'] },
        { type: 'scroll', x: 5, y: 6, scroll_x: 0, scroll_y: -300, keys: ['ctrl'] },
      ],
      [
        'scroll',
        { direction: 'left', amount: 50, x: 0, y: 0 },
        { type: 'scroll', x: 0, y: 0, scroll_x: -5000, scroll_y: 0 },
      ],
      [
        'scroll',
        { direction: 'right', amount: 1, x: 0, y: 0 },
        { type: 'scroll', x: 0, y: 0, scroll_x: 100, scroll_y: 0 },
      ],
      [
        'drag',
        { to_x: 5, to_y: 6, from_x: 1, from_y: 2, modifiers: ['shift'] },
        {
          type: 'drag',
          path: [
            { x: 1, y: 2 },
            { x: 5, y: 6 },
          ],
          keys: ['shift'],
        },
      ],
      ['move_mouse', { x: 3, y: 4 }, { type: 'move', x: 3, y: 4 }],
    ];

    it.each(BATCHED)('%s %j sends a batch of one, once', async (tool, args, action) => {
      const { res, sent } = await run(tool, { ...args, screenshot: true });
      expect(res.isError).toBeFalsy();
      expect(sent).toHaveLength(1);
      expect(sent[0].url).toBe(`${INPUT_URL}?screenshot=1`);
      expect(sent[0].body).toBe(JSON.stringify([action]));
      const [img] = imagesOf(res);
      expect(img.mimeType).toBe('image/png');
      expect(img.data).toBe(PNG_B64);
    });

    it('sends the settle and the shape in the query, beside context', async () => {
      const { sent } = await run('click', {
        x: 1,
        y: 2,
        context: true,
        screenshot: true,
        settle_ms: 0,
        screenshot_scale: 0.25,
        screenshot_format: 'jpeg',
        screenshot_quality: 40,
      });
      const q = new URL(sent[0].url).searchParams;
      expect(Object.fromEntries(q)).toEqual({
        context: '1',
        screenshot: '1',
        settle_ms: '0',
        scale: '0.25',
        format: 'jpeg',
        quality: '40',
      });
      const { sent: wide } = await run('move_mouse', {
        x: 1,
        y: 2,
        screenshot: true,
        settle_ms: 5000,
        screenshot_width: 640,
      });
      expect(Object.fromEntries(new URL(wide[0].url).searchParams)).toEqual({
        screenshot: '1',
        settle_ms: '5000',
        w: '640',
      });
    });
  });

  describe('refused before anything is sent', () => {
    const REFUSED: [string, Record<string, unknown>, RegExp][] = [
      ['click', { screenshot: true }, /give x and y/],
      ['click', { x: 1, y: 2, count: 3, screenshot: true }, /not 3 left clicks/],
      ['click', { x: 1, y: 2, count: 2, button: 'right', screenshot: true }, /not 2 right clicks/],
      ['scroll', { direction: 'down', screenshot: true }, /give x and y/],
      ['drag', { to_x: 1, to_y: 2, screenshot: true }, /give from_x and from_y/],
      ['press_key', { keys: ['shift'], hold_seconds: 1, screenshot: true }, /no held key/],
      ['click', { x: 1, y: 2, settle_ms: 100 }, /settle_ms applies only with screenshot: true/],
      [
        'type_text',
        { text: 'a', screenshot_format: 'jpeg', screenshot_quality: 5 },
        /screenshot_format, screenshot_quality apply only with screenshot: true/,
      ],
      [
        'move_mouse',
        { x: 1, y: 2, screenshot: true, screenshot_width: 640, screenshot_scale: 0.5 },
        /Give screenshot_width or screenshot_scale, not both/,
      ],
      [
        'move_mouse',
        { x: 1, y: 2, screenshot: true, screenshot_quality: 50 },
        /screenshot_quality applies to a JPEG only/,
      ],
      [
        'move_mouse',
        { x: 1, y: 2, screenshot: true, screenshot_format: 'png', screenshot_quality: 50 },
        /screenshot_quality applies to a JPEG only/,
      ],
      // The screenshot tool's own bounds.
      ['move_mouse', { x: 1, y: 2, screenshot: true, screenshot_width: 63 }, /./],
      ['move_mouse', { x: 1, y: 2, screenshot: true, screenshot_width: 3841 }, /./],
      ['move_mouse', { x: 1, y: 2, screenshot: true, screenshot_scale: 0 }, /./],
      ['move_mouse', { x: 1, y: 2, screenshot: true, screenshot_scale: 1.5 }, /./],
      ['move_mouse', { x: 1, y: 2, screenshot: true, screenshot_quality: 101 }, /./],
      ['move_mouse', { x: 1, y: 2, screenshot: true, screenshot_format: 'webp' }, /./],
      ['move_mouse', { x: 1, y: 2, screenshot: true, settle_ms: 5001 }, /./],
      ['move_mouse', { x: 1, y: 2, screenshot: true, settle_ms: -1 }, /./],
      ['move_mouse', { x: 1, y: 2, screenshot: true, settle_ms: 1.5 }, /./],
    ];

    it.each(REFUSED)('%s %j', async (tool, args, said) => {
      const { res, sent } = await run(tool, args);
      expect(res.isError).toBe(true);
      expect(textOf(res)).toMatch(said);
      expect(sent).toEqual([]);
    });

    it('takes quality with a width, which makes a JPEG, as the screenshot tool does', async () => {
      const { res, sent } = await run('move_mouse', {
        x: 1,
        y: 2,
        screenshot: true,
        screenshot_width: 640,
        screenshot_quality: 50,
      });
      expect(res.isError).toBeFalsy();
      expect(sent).toHaveLength(1);
    });

    it('keeps the checks a single action makes, ahead of the batch', async () => {
      // Half a point is refused as it always was, not as a missing point.
      const { res, sent } = await run('click', { x: 1, screenshot: true });
      expect(res.isError).toBe(true);
      expect(textOf(res)).toContain('give both x and y, or neither');
      expect(sent).toEqual([]);
    });
  });

  describe('the answer', () => {
    const json =
      (body: unknown, status = 200) =>
      () =>
        Response.json(body, { status });

    it('hands back the picture with the screenshot tool note', async () => {
      const { res } = await run('click', {
        x: 1,
        y: 2,
        screenshot: true,
        screenshot_scale: 0.5,
      });
      const text = textOf(res);
      expect(text).toContain('left_click at 1,2.');
      expect(text).toContain('The screen 700 ms after the action:');
      expect(text).toContain('Capture: 0123456789abcdef. Reuse this name as capture');
      expect(text).toContain('Capture size is 1280x800 pixels before cropping or scaling.');
      expect(text).toContain('divide its position by 0.5');
      expect(text).not.toContain(PNG_B64);
      expect(imagesOf(res)).toHaveLength(1);
    });

    it('names the settle it asked for', async () => {
      const { res } = await run('move_mouse', { x: 1, y: 2, screenshot: true, settle_ms: 1500 });
      expect(textOf(res)).toContain('The screen 1500 ms after the action:');
    });

    it('reports a picture that could not be taken beside an action that happened', async () => {
      const { res, sent } = await run(
        'type_text',
        { text: 'hi', screenshot: true },
        json({
          ok: true,
          completed: 1,
          results: [{ ok: true, mechanism: 'physical' }],
          screenshot_error: 'the guest did not answer a capture in time',
        }),
      );
      expect(res.isError).toBeFalsy();
      const text = textOf(res);
      expect(text).toContain('Typed 2 character(s) as US-layout key presses.');
      expect(text).toContain(
        'The screen after it could not be taken (the guest did not answer a capture in time).',
      );
      expect(text).toContain('The action happened all the same');
      expect(imagesOf(res)).toEqual([]);
      expect(sent).toHaveLength(1);
    });

    it('reads how text was typed from the action result in the batch', async () => {
      const { res } = await run(
        'type_text',
        { text: 'é', screenshot: true },
        json({
          ok: true,
          completed: 1,
          results: [{ ok: true, mechanism: 'unicode' }],
          screenshot: { media_type: 'image/png', data: PNG_B64 },
        }),
      );
      expect(textOf(res)).toContain('Typed 1 character(s) by GTK Unicode composition.');
      expect(textOf(res)).toContain('check the picture');
    });

    it('carries the windows and the picture together', async () => {
      const window = { id: '0x1', title: 'T', class: 'Xfce4-terminal', focused: true };
      const { res } = await run(
        'press_key',
        { keys: ['Return'], context: true, screenshot: true },
        json({
          ok: true,
          completed: 1,
          results: [{ ok: true }],
          context: { windows: [window], focused: window },
          screenshot: { media_type: 'image/png', data: PNG_B64 },
        }),
      );
      expect(res.isError).toBeFalsy();
      expect(textOf(res)).toContain('Pressed Return. The desktop now:');
      expect(textOf(res)).toContain('Xfce4-terminal');
      expect(imagesOf(res)).toHaveLength(1);
    });

    const unreadable: [string, unknown, RegExp][] = [
      ['an SVG', { media_type: 'image/svg+xml', data: PNG_B64 }, /typed image\/svg\+xml/],
      ['no type', { data: PNG_B64 }, /typed nothing/],
      ['bad base64', { media_type: 'image/png', data: 'not base64!' }, /not valid base64/],
      ['empty', { media_type: 'image/png', data: '' }, /is empty/],
      ['misplaced padding', { media_type: 'image/png', data: 'AA=A' }, /not valid base64/],
      ['too much padding', { media_type: 'image/png', data: 'A===' }, /not valid base64/],
      ['not an object', 'abc', /could not be read/],
    ];

    it.each(unreadable)('does not hand over %s as a picture', async (_name, screenshot, why) => {
      const { res } = await run(
        'move_mouse',
        { x: 1, y: 2, screenshot: true },
        json({ ok: true, completed: 1, results: [{ ok: true }], screenshot }),
      );
      expect(res.isError).toBeFalsy();
      expect(textOf(res)).toMatch(why);
      expect(textOf(res)).toContain('The action happened all the same');
      expect(imagesOf(res)).toEqual([]);
    });

    it('keeps a picture over the inline limit out of the context', async () => {
      const big = Buffer.alloc(MAX_INLINE_IMAGE_BYTES + 3).toString('base64');
      const { res } = await run(
        'move_mouse',
        { x: 1, y: 2, screenshot: true },
        json({
          ok: true,
          completed: 1,
          results: [{ ok: true }],
          screenshot: { media_type: 'image/png', data: big },
        }),
      );
      expect(res.isError).toBeFalsy();
      expect(textOf(res)).toContain(`over the ${MAX_INLINE_IMAGE_BYTES}-byte inline limit`);
      expect(textOf(res)).toContain('screenshot_scale');
      expect(imagesOf(res)).toEqual([]);
      expect(textOf(res).length).toBeLessThan(2000);
    });

    it('hands back a picture exactly at the inline limit', async () => {
      const data = Buffer.alloc(MAX_INLINE_IMAGE_BYTES).toString('base64');
      const { res } = await run(
        'move_mouse',
        { x: 1, y: 2, screenshot: true },
        json({
          ok: true,
          completed: 1,
          results: [{ ok: true }],
          screenshot: { media_type: 'image/jpeg', data },
        }),
      );
      expect(imagesOf(res)).toHaveLength(1);
    });

    it('does not offer a capture name the screenshot tool would refuse', async () => {
      const { res } = await run(
        'move_mouse',
        { x: 1, y: 2, screenshot: true },
        json({
          ok: true,
          completed: 1,
          results: [{ ok: true }],
          screenshot: {
            media_type: 'image/png',
            data: PNG_B64,
            capture: '../../etc',
            capture_size: '1280x800',
          },
        }),
      );
      expect(textOf(res)).not.toContain('Capture:');
      expect(textOf(res)).toContain('Capture size is 1280x800');
    });

    it('reports an action that stopped part way, with the picture of where it stopped', async () => {
      const error =
        'batch stopped at action 0: the desktop did not answer; earlier actions and part of this action may have applied; inspect the desktop before retrying';
      const { res, sent } = await run(
        'drag',
        { to_x: 5, to_y: 6, from_x: 1, from_y: 2, screenshot: true },
        json(
          {
            ok: false,
            completed: 0,
            results: [],
            failed_index: 0,
            error,
            screenshot: { media_type: 'image/png', data: PNG_B64 },
          },
          500,
        ),
      );
      expect(res.isError).toBe(true);
      const text = textOf(res);
      expect(text).toContain(error);
      expect(text).toContain('batch of one');
      expect(text).toContain('The screen 700 ms after the action stopped:');
      expect(text).not.toContain(PNG_B64);
      expect(imagesOf(res)).toHaveLength(1);
      expect(sent).toHaveLength(1);
    });

    it('does not advise sending a stopped batch again, whatever word it carries', async () => {
      const { res, sent } = await run(
        'type_text',
        { text: 'hello', screenshot: true },
        json(
          {
            ok: false,
            completed: 0,
            results: [],
            failed_index: 0,
            error: 'batch stopped at action 0: the input lane is busy',
            reason: 'contention',
            screenshot: { media_type: 'image/png', data: PNG_B64 },
          },
          409,
        ),
      );
      expect(res.isError).toBe(true);
      const text = textOf(res);
      expect(text).toContain('the input lane is busy');
      expect(text).toContain('never send it again blind');
      expect(text).not.toMatch(/worth sending again|works once it finishes|sent again shortly/);
      expect(imagesOf(res)).toHaveLength(1);
      expect(sent).toHaveLength(1);
    });

    it.each([
      ['results null', { ok: false, completed: 0, results: null, failed_index: 0 }],
      ['no results', { ok: false, completed: 0, failed_index: 0 }],
      ['only a failed index', { ok: false, failed_index: 0 }],
    ])('treats a stopped batch with %s as one that may have run', async (_name, batch) => {
      const { res } = await run(
        'click',
        { x: 1, y: 2, screenshot: true },
        json({ ...batch, error: 'batch stopped at action 0: busy', reason: 'contention' }, 409),
      );
      expect(res.isError).toBe(true);
      expect(textOf(res)).toContain('never send it again blind');
      expect(textOf(res)).not.toMatch(/worth sending again|works once it finishes/);
    });

    it.each([
      ['a server error with no body', () => new Response('', { status: 500 })],
      [
        'a proxy page in place of the answer',
        () => new Response('<html>Bad gateway</html>', { status: 502 }),
      ],
      [
        'a server error whose body broke off',
        () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('{"ok":false,"completed":0,'));
                controller.error(new TypeError('terminated'));
              },
            }),
            { status: 500, headers: { 'Content-Type': 'application/json' } },
          ),
      ],
    ])('says how far the action got is unknown after %s', async (_name, answer) => {
      const { res, sent } = await run('click', { x: 1, y: 2, screenshot: true }, answer);
      expect(res.isError).toBe(true);
      expect(textOf(res)).toContain('does not say how far it got');
      expect(textOf(res)).not.toContain('Bad gateway</html>');
      expect(sent).toHaveLength(1);
    });

    it('says the outcome is unknown after an answer too large to read', async () => {
      // Past the 48 MiB JSON read limit, streamed so the test does not hold it.
      const chunk = new Uint8Array(1024 * 1024).fill(0x20);
      let sentChunks = 0;
      const { res, sent } = await run(
        'click',
        { x: 1, y: 2, screenshot: true },
        () =>
          new Response(
            new ReadableStream({
              pull(controller) {
                if (sentChunks++ < 50) controller.enqueue(chunk);
                else controller.close();
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
      );
      expect(res.isError).toBe(true);
      expect(textOf(res)).toMatch(/refusing to buffer the rest/);
      expect(textOf(res)).toMatch(/whether it happened is unknown/);
      expect(sent).toHaveLength(1);
    });

    it.each([
      ['an empty body', () => new Response('', { status: 200 })],
      ['JSON null', () => Response.json(null)],
      ['a body that is not JSON', () => new Response('<html>proxy error</html>', { status: 200 })],
    ])('says the outcome is unknown after %s', async (_name, answer) => {
      const { res, sent } = await run('click', { x: 1, y: 2, screenshot: true }, answer);
      expect(res.isError).toBe(true);
      const text = textOf(res);
      expect(text).toMatch(/whether it happened is unknown/);
      expect(text).not.toContain('left_click at');
      expect(text).not.toContain('proxy error');
      expect(sent).toHaveLength(1);
    });

    it('reports an action that stopped part way with no picture', async () => {
      const { res } = await run(
        'click',
        { x: 1, y: 2, screenshot: true },
        json(
          {
            ok: false,
            completed: 0,
            results: [],
            failed_index: 0,
            error: 'batch stopped at action 0: boom',
            screenshot_error: 'a failed batch answer with its picture would exceed 1 MiB',
          },
          500,
        ),
      );
      expect(res.isError).toBe(true);
      expect(textOf(res)).toContain('batch stopped at action 0: boom');
      expect(textOf(res)).toContain('would exceed 1 MiB');
      expect(textOf(res)).not.toContain('happened all the same');
      expect(imagesOf(res)).toEqual([]);
    });

    it('reads a stopped batch whose answer is just under 1 MiB', async () => {
      const room = 1024 * 1024 - 400;
      const data = Buffer.alloc(Math.floor((room * 3) / 4 / 3) * 3).toString('base64');
      const body = JSON.stringify({
        ok: false,
        completed: 0,
        results: [],
        failed_index: 0,
        error: 'batch stopped at action 0: boom',
        screenshot: { media_type: 'image/jpeg', data },
      });
      expect(body.length).toBeLessThanOrEqual(1024 * 1024);
      const { res } = await run(
        'click',
        { x: 1, y: 2, screenshot: true },
        () => new Response(body, { status: 500, headers: { 'Content-Type': 'application/json' } }),
      );
      expect(textOf(res)).toContain('batch stopped at action 0: boom');
      expect(imagesOf(res)).toHaveLength(1);
    });

    it('reports a success status whose batch says it did not finish as a failure', async () => {
      const { res } = await run(
        'click',
        { x: 1, y: 2, screenshot: true },
        json({
          ok: false,
          completed: 0,
          results: [],
          error: 'batch stopped at action 0: boom',
          screenshot: { media_type: 'image/png', data: PNG_B64 },
        }),
      );
      expect(res.isError).toBe(true);
      expect(textOf(res)).toContain('did not finish: batch stopped at action 0: boom');
      expect(imagesOf(res)).toHaveLength(1);
    });

    it.each([
      ['an empty object', {}],
      ['an array', []],
      ['ok without a count', { ok: true, results: [] }],
      ['no action completed', { ok: true, completed: 0, results: [] }],
      ['ok as a string', { ok: 'true', completed: 1, results: [{ ok: true }] }],
    ])('does not claim an action that %s does not confirm', async (_name, answer) => {
      const { res, sent } = await run('click', { x: 1, y: 2, screenshot: true }, json(answer));
      expect(res.isError).toBe(true);
      expect(textOf(res)).toContain('without confirming that the action completed');
      expect(textOf(res)).not.toContain('left_click at');
      expect(textOf(res)).not.toContain('happened all the same');
      expect(sent).toHaveLength(1);
    });

    it.each([
      [
        'an older platform',
        400,
        { error: 'unknown query parameter "screenshot"' },
        /unknown query parameter "screenshot"/,
      ],
      [
        'a macOS computer asked for a shape',
        409,
        {
          error: 'a macOS computer answers the full-size PNG only',
          reason: 'unsupported_on_macos',
        },
        /full-size PNG only/,
      ],
      ['an unavailable platform', 503, { error: 'try again shortly' }, /try again shortly/],
    ])('passes %s through, once', async (_name, status, body, said) => {
      const { res, sent } = await run(
        'move_mouse',
        { x: 1, y: 2, screenshot: true, screenshot_scale: 0.5 },
        json(body, status),
      );
      expect(res.isError).toBe(true);
      expect(textOf(res)).toMatch(said);
      expect(imagesOf(res)).toEqual([]);
      expect(sent).toHaveLength(1);
    });

    it('sends the action once when the answer is lost', async () => {
      const { res, sent } = await run('click', { x: 1, y: 2, screenshot: true }, () => {
        throw new TypeError('fetch failed', {
          cause: Object.assign(new Error('socket hang up'), { code: 'UND_ERR_SOCKET' }),
        });
      });
      expect(res.isError).toBe(true);
      expect(sent).toHaveLength(1);
    });
  });
});
