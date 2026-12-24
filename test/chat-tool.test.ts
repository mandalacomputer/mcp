import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { HEARTBEAT_MS } from '../src/poll.js';
import { CHAT_COMPLETION, connect, installFakePlatform } from './harness.js';

const task = { messages: [{ role: 'user', content: 'Open the browser' }] };
const ACCOUNT = 'com_chat_account_sentinel';
const MODEL = 'sk-ant-chat-model-sentinel';
let platform: ReturnType<typeof installFakePlatform>;
let connection: Awaited<ReturnType<typeof connect>>;
let release: Mock<() => void>;
function answer(value: unknown, status = 200, headers = {}) {
  const previous = globalThis.fetch;
  globalThis.fetch = async (...args) => {
    await previous(...args);
    return new Response(JSON.stringify(value), {
      status,
      headers: { 'Content-Type': 'application/json', ...headers },
    });
  };
}
const text = (value: unknown) => JSON.stringify(value);
beforeEach(async () => {
  platform = installFakePlatform();
  release = vi.fn<() => void>();
  connection = await connect({ apiKey: ACCOUNT, modelKey: MODEL, activity: () => release });
});
afterEach(async () => {
  vi.useRealTimers();
  await connection.close();
  platform.restore();
  vi.restoreAllMocks();
});

describe('BYOK JSON chat request and response contract', () => {
  it('sends the whole textual message array with body computer, fixed stream false and only caller keys', async () => {
    const messages = [
      { role: 'system', content: 'Standing instructions' },
      { role: 'user', content: 'Old task' },
      { role: 'assistant', content: 'Previous response' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'New ' },
          { type: 'text', text: 'task' },
        ],
      },
    ];
    const result = await connection.call('run_agent_chat', {
      computer_id: 'vm-other',
      messages,
      model: 'claude-explicit',
      max_steps: 4,
    });
    expect(result.isError).not.toBe(true);
    expect(platform.calls).toHaveLength(1);
    expect(platform.calls[0]).toMatchObject({
      method: 'POST',
      path: '/chat/completions',
      body: {
        computer_id: 'vm-other',
        messages,
        model: 'claude-explicit',
        max_steps: 4,
        stream: false,
      },
      headers: { authorization: `Bearer ${ACCOUNT}`, 'x-model-key': MODEL },
    });
    expect([...platform.calls[0].query]).toEqual([]);
    expect(text(result)).not.toContain(ACCOUNT);
    expect(text(result)).not.toContain(MODEL);
    expect(release).toHaveBeenCalledOnce();
    const tool = (await connection.client.listTools()).tools.find(
      (t) => t.name === 'run_agent_chat',
    );
    expect(tool?.annotations?.openWorldHint).toBe(true);
    expect(tool?.annotations?.readOnlyHint).not.toBe(true);
    expect(tool?.description).toContain('last user');
    expect(tool?.description).toContain('resetTimeoutOnProgress');
    expect(tool?.description).toContain('nothing is returned until the run ends');
    expect(tool?.description).not.toMatch(/120 seconds|524/);
    expect(tool?.description).toContain('Use run_agent, which streams');
  });
  it('omits unspecified model and preserves completion, usage and underlying stop metadata', async () => {
    const result = await connection.call('run_agent_chat', task);
    expect(result.isError).not.toBe(true);
    expect(text(result)).toContain('finished');
    expect(platform.calls[0].body).toEqual({
      ...task,
      computer_id: 'vm-1',
      max_steps: 20,
      stream: false,
    });
    for (const field of [
      'chatcmpl-fixture',
      'mandala-agent',
      'prompt_tokens',
      'completion_tokens',
      'total_tokens',
      'end_turn',
    ])
      expect(text(result)).toContain(field);
  });
  it.each([
    { messages: [] },
    { messages: [{ role: 'assistant', content: 'No task' }] },
    {
      messages: [
        { role: 'user', content: 'Old task' },
        { role: 'user', content: '  ' },
      ],
    },
    { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: 'not-text' }] }] },
    { messages: [null] },
    { ...task, model: ' ' },
    ...[0, 101, 1.5].map((max_steps) => ({ ...task, max_steps })),
  ])('rejects invalid chat arguments %# before requests or heartbeat', async (args) => {
    const log = vi.spyOn(connection.server.server, 'sendLoggingMessage');
    expect((await connection.call('run_agent_chat', args)).isError).toBe(true);
    expect(platform.calls).toHaveLength(0);
    expect(log).not.toHaveBeenCalled();
  });
  it.each([
    'max_steps',
    'refusal',
    'max_tokens',
    'model_context_window_exceeded',
    'pause_turn',
    'unknown',
  ])('does not report stop=%s as successful even with finish_reason stop', async (stop) => {
    answer({ ...CHAT_COMPLETION, agent: { ...CHAT_COMPLETION.agent, stop } });
    const result = await connection.call('run_agent_chat', task);
    expect(result.isError).toBe(true);
    expect(text(result)).toContain(stop);
    expect(text(result)).toContain('total_tokens');
    expect(platform.calls).toHaveLength(1);
  });
  it.each([
    { ...CHAT_COMPLETION, agent: undefined },
    { ...CHAT_COMPLETION, agent: { computer_id: 'vm-1', steps: 2 } },
    { ...CHAT_COMPLETION, choices: [] },
    { ...CHAT_COMPLETION, choices: null },
    {
      ...CHAT_COMPLETION,
      choices: [{ message: { role: 'assistant', content: 'Partial answer' } }],
    },
    { ...CHAT_COMPLETION, choices: [{ ...CHAT_COMPLETION.choices[0], finish_reason: 'length' }] },
    { ...CHAT_COMPLETION, agent: { ...CHAT_COMPLETION.agent, computer_id: 'wrong' } },
    { ...CHAT_COMPLETION, usage: { ...CHAT_COMPLETION.usage, total_tokens: 99 } },
    { ...CHAT_COMPLETION, agent: { ...CHAT_COMPLETION.agent, steps: 21 } },
    {},
    null,
  ])(
    'refuses malformed or conflicting terminal envelope %# with valid partial fields kept',
    async (response) => {
      answer(response);
      const result = await connection.call('run_agent_chat', task);
      expect(result.isError).toBe(true);
      expect(platform.calls).toHaveLength(1);
      expect(release).toHaveBeenCalledOnce();
      if (response && 'usage' in response) expect(text(result)).toContain('prompt_tokens');
      if (response && 'id' in response) expect(text(result)).toContain('chatcmpl-fixture');
    },
  );
  it('keeps valid token counts and assistant text when part of the terminal metadata is malformed', async () => {
    answer({
      ...CHAT_COMPLETION,
      usage: { prompt_tokens: 'invalid', completion_tokens: 7, total_tokens: 30 },
      agent: { steps: 2 },
      choices: [{ message: { role: 'assistant', content: 'Partial answer' } }],
    });
    const result = await connection.call('run_agent_chat', task);
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('Partial answer');
    expect(text(result)).toContain('completion_tokens');
    expect(text(result)).toContain('steps');
    expect(text(result)).not.toContain('invalid');
  });
  it('redacts provider-echoed keys in known fields as well as ignoring unknown objects', async () => {
    answer({
      ...CHAT_COMPLETION,
      choices: [
        {
          ...CHAT_COMPLETION.choices[0],
          message: { role: 'assistant', content: `Sentinels: ${ACCOUNT} ${MODEL}` },
        },
      ],
      request: { Authorization: ACCOUNT },
      extra: MODEL,
    });
    const result = await connection.call('run_agent_chat', task);
    expect(text(result)).not.toContain(ACCOUNT);
    expect(text(result)).not.toContain(MODEL);
    expect(text(result)).toContain('[redacted]');
    expect(text(result)).not.toContain('Authorization');
  });
});

describe('flat and nested chat failures', () => {
  it.each([{}, [], 12, null, ' '])(
    'does not expose discarded response fields through a malformed nested message: %j',
    async (message) => {
      answer(
        { error: { message, request: { Authorization: 'DO-NOT-ECHO' } }, secret: 'DO-NOT-ECHO' },
        401,
      );
      const result = await connection.call('run_agent_chat', task);
      expect(result.isError).toBe(true);
      expect(text(result)).not.toContain('DO-NOT-ECHO');
      expect(text(result)).not.toContain('Authorization');
      expect(text(result)).toContain('without a usable error message');
    },
  );
  it.each([
    { reason: 'missing', phrase: 'was not supplied' },
    { reason: 'invalid', phrase: 'was not accepted' },
    { reason: 'revoked', phrase: 'authority was revoked' },
    { reason: undefined, phrase: 'account key or model key' },
    { reason: 'future-reason', phrase: 'account key or model key' },
  ])(
    'preserves nested 401 classification and outer correlation: $reason',
    async ({ reason, phrase }) => {
      answer(
        {
          error: {
            message: 'Run credential refused',
            code: 503,
            reason,
            request_id: 'provider-id',
            usage: CHAT_COMPLETION.usage,
            steps: [{ n: 1, detail: 'clicked once' }],
          },
          request_id: 'body-id',
        },
        401,
        {
          'X-Request-ID': 'header-id',
          ...(reason === 'revoked' ? { 'WWW-Authenticate': 'Bearer error="invalid_token"' } : {}),
        },
      );
      const result = await connection.call('run_agent_chat', task);
      expect(result.isError).toBe(true);
      expect(text(result)).toContain(phrase);
      expect(text(result)).toContain('header-id');
      expect(text(result)).not.toContain('body-id');
      expect(text(result)).not.toContain('provider-id');
      expect(text(result)).toContain('clicked once');
      expect(text(result)).not.toContain('worth sending again');
      if (reason === 'revoked') expect(text(result)).toContain('invalid_token');
      else expect(text(result)).not.toContain('www_authenticate');
      expect(platform.calls).toHaveLength(1);
    },
  );
  it('keeps top-level classification ahead of a contradictory nested reason', async () => {
    answer({ reason: 'invalid', error: { message: 'refused', reason: 'revoked' } }, 401);
    const result = await connection.call('run_agent_chat', task);
    expect(text(result)).toContain('was not accepted');
    expect(text(result)).not.toContain('revoked');
  });
  it('redacts echoed keys in every new diagnostic field after composing the result', async () => {
    answer({ error: { message: 'refused', reason: MODEL }, request_id: ACCOUNT }, 401, {
      Allow: MODEL,
      'WWW-Authenticate': ACCOUNT,
    });
    const result = await connection.call('run_agent_chat', task);
    expect(text(result)).not.toContain(MODEL);
    expect(text(result)).not.toContain(ACCOUNT);
    expect(text(result)).toContain('[redacted]');
  });
  it('does not repeat oversized diagnostic strings in chat metadata', async () => {
    answer(
      { error: { message: 'refused', reason: 'r'.repeat(129) }, request_id: 'i'.repeat(257) },
      401,
      { Allow: 'a'.repeat(513), 'WWW-Authenticate': 'w'.repeat(513) },
    );
    const result = await connection.call('run_agent_chat', task);
    expect(text(result)).toContain('metadata was omitted');
    for (const marker of ['r'.repeat(129), 'i'.repeat(257), 'a'.repeat(513), 'w'.repeat(513)])
      expect(text(result)).not.toContain(marker);
  });
  it('bounds valid native accounting and keeps the incomplete-work warning', async () => {
    answer(
      {
        error: {
          message: 'Run failed',
          usage: CHAT_COMPLETION.usage,
          agent: {
            computer_id: 'vm-1',
            usage: {
              input_tokens: 1,
              output_tokens: 1,
              cache_read_tokens: 0,
              cache_write_tokens: 0,
            },
            steps: [{ n: 1, detail: 'x'.repeat(5000) }],
          },
        },
      },
      401,
    );
    const result = await connection.call('run_agent_chat', task);
    expect(text(result)).toContain('oversized and omitted');
    expect(text(result)).toContain('incomplete');
    expect(text(result)).not.toContain('x'.repeat(5000));
    expect(text(result).length).toBeLessThan(6000);
  });
  it('tells the model to back off from an edge 429 with no body', async () => {
    const previous = globalThis.fetch;
    globalThis.fetch = async (...args) => {
      await previous(...args);
      return new Response('', { status: 429 });
    };
    const result = await connection.call('run_agent_chat', task);
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('HTTP 429');
    expect(text(result)).toContain('doubling the wait');
    expect(text(result)).toContain('take a screenshot');
    expect(text(result)).not.toContain('nothing was done');
    expect(text(result)).not.toContain('same call is safe');
  });
  it.each([
    [
      'a body whose read failed part way',
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"error":{'));
              controller.error(new Error('connection reset'));
            },
          }),
          { status: 429 },
        ),
    ],
    [
      'a run envelope too large to keep as JSON',
      () =>
        new Response(
          JSON.stringify({
            error: { message: 'model API: 429', steps: [{ n: 1 }], pad: 'x'.repeat(1_100_000) },
          }),
          { status: 429, headers: { 'content-type': 'application/json' } },
        ),
    ],
  ])('never calls a chat 429 with %s safe to resend', async (_, response) => {
    const previous = globalThis.fetch;
    globalThis.fetch = async (...args) => {
      await previous(...args);
      return response();
    };
    const result = await connection.call('run_agent_chat', task);
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('HTTP 429');
    expect(text(result)).not.toContain('nothing was done');
    expect(text(result)).not.toContain('same call is safe');
    expect(text(result)).toContain('take a screenshot');
  });
  it.each([
    ['an empty body', () => new Response('', { status: 429, headers: { 'retry-after': '60' } })],
    [
      'a body whose read failed part way',
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"error":{'));
              controller.error(new Error('connection reset'));
            },
          }),
          { status: 429, headers: { 'retry-after': '60' } },
        ),
    ],
  ])('names the Retry-After on an unreadable chat 429 with %s', async (_, response) => {
    const previous = globalThis.fetch;
    globalThis.fetch = async (...args) => {
      await previous(...args);
      return response();
    };
    const result = await connection.call('run_agent_chat', task);
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('HTTP 429');
    expect(text(result)).toContain('after 60 seconds');
    expect(text(result)).not.toContain('1, 2, 4, 8');
    expect(text(result)).not.toContain('nothing was done');
    expect(text(result)).not.toContain('same call is safe');
    expect(text(result)).toContain('take a screenshot');
  });
  it.each([
    ['a nested run envelope', { error: { message: 'model API: 429 rate_limit_error' } }],
    [
      'a flat body that records steps',
      { error: 'model API: 429 rate_limit_error', steps: [{ n: 1, detail: 'clicked once' }] },
    ],
  ])('gives no resend advice for a chat 429 carrying %s', async (_, body) => {
    answer(body, 429);
    const result = await connection.call('run_agent_chat', task);
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('HTTP 429');
    expect(text(result)).not.toContain('double the wait');
    expect(text(result)).not.toContain('which clears with time');
    expect(text(result)).not.toContain('same call is safe');
  });
  it.each([401, 403, 402, 429, 503])(
    'preserves actual HTTP %i despite conflicting nested code and retained billed work',
    async (status) => {
      answer(
        {
          error: {
            message: `Provider refused ${MODEL} ${ACCOUNT}`,
            code: 200,
            reason: 'contention',
            steps: [{ n: 1, action: 'click', detail: 'clicked once', secret: MODEL }],
            usage: CHAT_COMPLETION.usage,
            request: { headers: { Authorization: ACCOUNT } },
          },
        },
        status,
        { 'Retry-After': '3' },
      );
      const result = await connection.call('run_agent_chat', task);
      expect(result.isError).toBe(true);
      expect(text(result)).toContain(`HTTP ${status}`);
      expect(text(result)).toContain('clicked once');
      expect(text(result)).toContain('prompt_tokens');
      expect(text(result)).toContain('already recorded work');
      expect(text(result)).toContain('3000');
      expect(text(result)).not.toContain(ACCOUNT);
      expect(text(result)).not.toContain(MODEL);
      expect(text(result)).not.toContain('headers');
      expect(platform.calls).toHaveLength(1);
      expect(release).toHaveBeenCalledOnce();
      if (status === 401) {
        expect(text(result)).toContain('account key or model key');
        expect(text(result)).not.toContain('credential this server is using stopped');
      }
      if (status === 403) expect(text(result)).toContain('permission_error');
      if (status === 402) expect(text(result)).toContain('billing_error');
    },
  );
  // OPL-5437: on this route a 402 and an unrevoked 403 are the model
  // provider's statuses for the configured model key. Advice that blamed the
  // Mandala plan or role sent the user to fix the wrong account.
  it.each([
    { status: 402, word: 'billing_error' },
    { status: 504, word: 'timeout_error' },
    { status: 529, word: 'overloaded_error' },
  ])('reads a provider $status as the model key, not the plan', async ({ status, word }) => {
    answer({ error: { message: 'model API: error', code: status } }, status);
    const result = await connection.call('run_agent_chat', task);
    expect(result.isError).toBe(true);
    expect(text(result)).toContain(word);
    expect(text(result)).toContain('model-provider account');
    expect(text(result)).toContain('not the Mandala plan');
    expect(text(result)).not.toContain('plan on this account');
    expect(text(result)).not.toContain('not something waiting fixes');
  });
  it('reads an unrevoked 403 as a possible model-key permission error, not the role', async () => {
    answer({ error: { message: 'model API: permission denied', code: 403 } }, 403);
    const result = await connection.call('run_agent_chat', task);
    expect(text(result)).toContain('permission_error');
    expect(text(result)).not.toContain('a role that changed');
  });
  // A flat {error: string} is the platform refusing before any run started
  // (the role gate), not a provider's answer inside a run: it keeps the role
  // advice, and nothing was billed.
  it('keeps the role advice for a flat pre-run 403 from the role gate', async () => {
    answer(
      {
        error:
          'Your role on this account is viewer, and POST /chat/completions needs member. Ask an owner to change your role.',
      },
      403,
    );
    const result = await connection.call('run_agent_chat', task);
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('a role too low');
    expect(text(result)).toContain('Retrying does not help');
    expect(text(result)).not.toContain('permission_error');
    expect(text(result)).not.toContain('model-provider account');
    expect(text(result)).not.toContain('completed steps were already billed');
  });
  it('keeps the plan advice for a flat pre-run 402', async () => {
    answer({ error: 'Your plan does not include agent runs.' }, 402);
    const result = await connection.call('run_agent_chat', task);
    expect(text(result)).toContain('the plan on this account');
    expect(text(result)).not.toContain('billing_error');
  });
  it('keeps account advice for a 403 the platform marked revoked', async () => {
    answer({ error: { message: 'account suspended', code: 403, reason: 'revoked' } }, 403);
    const result = await connection.call('run_agent_chat', task);
    expect(text(result)).toContain('a role that changed, an account suspended');
    expect(text(result)).not.toContain('permission_error');
  });
  it('says a bodiless 524 is a proxy giving up on a request that does not stream', async () => {
    const previous = globalThis.fetch;
    globalThis.fetch = async (...args) => {
      await previous(...args);
      return new Response('', { status: 524 });
    };
    const result = await connection.call('run_agent_chat', task);
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('A proxy on the way gave up');
    expect(text(result)).toContain('use run_agent, which streams');
  });
  it.each([
    { kind: 'bodiless', response: () => new Response('', { status: 524 }) },
    {
      kind: 'HTML',
      response: () =>
        new Response('<html><body>A timeout occurred</body></html>', {
          status: 524,
          headers: { 'content-type': 'text/html' },
        }),
    },
  ])(
    'says one thing about a $kind 524: a proxy gave up and the run stopped',
    async ({ response }) => {
      const previous = globalThis.fetch;
      globalThis.fetch = async (...args) => {
        await previous(...args);
        return response();
      };
      const result = await connection.call('run_agent_chat', task);
      expect(result.isError).toBe(true);
      const said = text(result);
      expect(said).toContain('A proxy on the way gave up');
      expect(said).not.toContain('120 seconds');
      expect(said).toContain('the run was stopped');
      expect(said).toContain('use run_agent, which streams');
      expect(said).toContain('Do not call run_agent_chat again with the same task');
      expect(said).toContain('(HTTP 524)');
      // The shared gateway text says the work carries on; this route stops it.
      for (const contradiction of [
        'carries on',
        'Nothing was cancelled',
        'still working',
        'foreground exec',
      ]) {
        expect(said).not.toContain(contradiction);
      }
      expect(said.split('A proxy on the way gave up').length - 1).toBe(1);
      expect(said.split('the run was stopped').length - 1).toBe(1);
      expect(said).toContain('Chat refusal metadata');
    },
  );
  it.each([
    { read: 80, write: 10 },
    { read: 0, write: 0 },
  ])(
    'preserves native usage and cache counts in the nested agent failure extension: %j',
    async (cache) => {
      const native = {
        input_tokens: 100,
        output_tokens: 5,
        cache_read_tokens: cache.read,
        cache_write_tokens: cache.write,
      };
      const recordedStep = {
        n: 1,
        tool: 'computer',
        action: 'left_click',
        detail: `clicked ${MODEL} ${ACCOUNT}`,
      };
      answer(
        {
          error: {
            message: 'Authority changed after billed work',
            code: 200,
            reason: 'revoked',
            usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 },
            steps: [recordedStep],
            agent: {
              computer_id: 'vm-1',
              usage: { ...native, unknown_usage: 'DO-NOT-ECHO' },
              steps: [{ ...recordedStep, unknown_step: 'DO-NOT-ECHO' }],
              unknown_agent: 'DO-NOT-ECHO',
            },
          },
        },
        403,
        { 'Retry-After': '2' },
      );
      const result = await connection.call('run_agent_chat', task);
      expect(result.isError).toBe(true);
      const last = result.content.at(-1);
      const metadata = JSON.parse(last?.type === 'text' ? last.text.split('\n\n')[1] : '{}');
      expect(metadata.agent).toEqual({
        computer_id: 'vm-1',
        usage: native,
        steps: [{ ...recordedStep, detail: 'clicked [redacted] [redacted]' }],
      });
      expect(metadata.status).toBe(403);
      expect(metadata.retry_after_ms).toBe(2000);
      expect(text(result)).toContain('prompt_tokens');
      expect(text(result)).toContain('already recorded work');
      expect(text(result)).toContain('no longer permits the run');
      expect(text(result)).not.toContain('DO-NOT-ECHO');
      expect(text(result)).not.toContain(ACCOUNT);
      expect(text(result)).not.toContain(MODEL);
      expect(platform.calls).toHaveLength(1);
      expect(release).toHaveBeenCalledOnce();
    },
  );
  it.each([undefined, -1, '80'])(
    'marks invalid native cache metadata as incomplete: %j',
    async (cacheRead) => {
      answer(
        {
          error: {
            message: 'Run failed',
            usage: CHAT_COMPLETION.usage,
            steps: [{ n: 1, tool: 'computer', detail: 'Valid recorded action' }],
            agent: {
              computer_id: 'vm-1',
              usage: {
                input_tokens: 23,
                output_tokens: 7,
                cache_read_tokens: cacheRead,
                cache_write_tokens: 0,
              },
              steps: [],
              unknown: 'DO-NOT-ECHO',
            },
          },
        },
        403,
      );
      const result = await connection.call('run_agent_chat', task);
      const last = result.content.at(-1);
      const metadata = JSON.parse(last?.type === 'text' ? last.text.split('\n\n')[1] : '{}');
      expect(result.isError).toBe(true);
      expect(metadata.incomplete).toBe(true);
      expect(metadata).not.toHaveProperty('agent');
      expect(text(result)).toContain('Valid recorded action');
      expect(text(result)).toContain('prompt_tokens');
      expect(text(result)).toContain('Native agent failure metadata');
      expect(text(result)).not.toContain('DO-NOT-ECHO');
      expect(platform.calls).toHaveLength(1);
    },
  );
  it('continues to support flat preflight errors', async () => {
    answer({ error: 'model key is required', reason: 'unsupported' }, 400);
    const result = await connection.call('run_agent_chat', task);
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('model key is required');
    expect(platform.calls).toHaveLength(1);
  });
  // OPL-5526: an RFC 9457 body (no `error`, a `detail` and/or `title`) is how
  // an edge answers its own 403s and 5xx. Every other tool shows its sentence;
  // this one used to fall back to "without a usable error message".
  it('shows an RFC 9457 403 body detail and keeps the 403 advice', async () => {
    answer({ title: 'Forbidden', detail: 'The edge refused this request' }, 403, {
      'Content-Type': 'application/problem+json',
    });
    const result = await connection.call('run_agent_chat', task);
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('The edge refused this request');
    expect(text(result)).not.toContain('without a usable error message');
    expect(text(result)).toContain('a role too low');
    expect(text(result)).toContain('Retrying does not help');
    expect(text(result)).not.toContain('permission_error');
  });
  it('shows an RFC 9457 title when the body has no detail', async () => {
    answer({ title: 'Forbidden by policy' }, 403, { 'Content-Type': 'application/problem+json' });
    const result = await connection.call('run_agent_chat', task);
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('Forbidden by policy');
    expect(text(result)).not.toContain('without a usable error message');
  });
  // 521-523 mean the platform was never reached, so a body there is not its
  // account of the request: the server's own wording wins over its detail.
  it('keeps the origin-unreachable wording for a 522 whatever its RFC 9457 body says', async () => {
    answer({ title: 'x', detail: 'retry immediately' }, 522, {
      'Content-Type': 'application/problem+json',
    });
    const result = await connection.call('run_agent_chat', task);
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('a proxy in front of the platform could not reach it');
    expect(text(result)).not.toContain('retry immediately');
    expect(text(result)).not.toContain('without a usable error message');
  });
  it('prefers the platform sentence over an RFC 9457 detail', async () => {
    answer({ error: 'platform sentence', detail: 'edge detail', title: 'edge title' }, 403);
    const result = await connection.call('run_agent_chat', task);
    expect(text(result)).toContain('platform sentence');
    expect(text(result)).not.toContain('edge detail');
    expect(text(result)).not.toContain('edge title');
  });
  it('still falls back when a record body has no error, detail or title', async () => {
    answer({ type: 'about:blank', status: 403 }, 403);
    const result = await connection.call('run_agent_chat', task);
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('Chat request failed without a usable error message');
  });
});

describe('chat heartbeat and callback lifetime', () => {
  it.each(['success', 'error', 'malformed', 'cancelled'] as const)(
    'counts neutral heartbeats and stops after %s',
    async (outcome) => {
      const prior = globalThis.fetch;
      let finish!: () => void;
      const pending = new Promise<void>((resolve) => {
        finish = resolve;
      });
      let started = false;
      let forwardedSignal: AbortSignal | null | undefined;
      globalThis.fetch = async (...args) => {
        started = true;
        forwardedSignal = args[1]?.signal;
        await pending;
        await prior(...args);
        return new Response(
          JSON.stringify(
            outcome === 'error'
              ? { error: { message: 'run refused' } }
              : outcome === 'malformed'
                ? {}
                : CHAT_COMPLETION,
          ),
          {
            status: outcome === 'error' ? 403 : 200,
            headers: { 'Content-Type': 'application/json' },
          },
        );
      };
      vi.useFakeTimers();
      const beats: { progress: number; total?: number; message?: string }[] = [];
      const logs = vi.spyOn(connection.server.server, 'sendLoggingMessage');
      const controller = new AbortController();
      const result = connection.client
        .callTool({ name: 'run_agent_chat', arguments: task }, undefined, {
          signal: controller.signal,
          resetTimeoutOnProgress: true,
          onprogress: (p) => {
            beats.push(p);
          },
        })
        .catch((error) => error);
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(started).toBe(true);
        await vi.advanceTimersByTimeAsync(HEARTBEAT_MS * 2 + 1);
        expect(beats.length).toBeGreaterThanOrEqual(3);
        expect(beats.map((p) => p.progress)).toEqual(beats.map((_, i) => i + 1));
        expect(
          beats.every((p) => p.total === undefined && p.message?.includes('not completed actions')),
        ).toBe(true);
        expect(text(beats)).not.toContain(MODEL);
        expect(text(logs.mock.calls)).not.toContain(ACCOUNT);
        if (outcome === 'cancelled') {
          controller.abort();
          await result;
          await vi.advanceTimersByTimeAsync(0);
          expect(release).not.toHaveBeenCalled();
          expect(forwardedSignal?.aborted).toBe(true);
        }
      } finally {
        finish();
      }
      const response = await result;
      await vi.advanceTimersByTimeAsync(0);
      if (outcome === 'success') expect(response.isError).not.toBe(true);
      if (outcome === 'error' || outcome === 'malformed') expect(response.isError).toBe(true);
      expect(release).toHaveBeenCalledOnce();
      const before = beats.length;
      const logged = logs.mock.calls.length;
      await vi.advanceTimersByTimeAsync(HEARTBEAT_MS * 2);
      expect(beats).toHaveLength(before);
      expect(logs).toHaveBeenCalledTimes(logged);
      expect(platform.calls).toHaveLength(1);
    },
  );
  it('does not dispatch an already-cancelled caller request', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      connection.client.callTool({ name: 'run_agent_chat', arguments: task }, undefined, {
        signal: controller.signal,
      }),
    ).rejects.toThrow();
    expect(platform.calls).toHaveLength(0);
  });
});
