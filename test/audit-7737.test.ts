/**
 * What the 12-23 SDK audit (OPL-7737) found: a stopped or booting macOS computer
 * waited on as if a start were unknown, a desktop link that sent macOS callers
 * to clipboard tools refused there, named refusals of a capture reported as
 * possibly committed, an SSH read that called an unsupported computer a refused
 * setting, and a definite macOS suspend refusal reported as an unknown outcome.
 */

import { readFileSync } from 'node:fs';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isTransient, macFull, outcomeUnknownOn503, UnavailableError } from '../src/errors.js';
import { connect, installFakePlatform, SSH_SETTING } from './harness.js';

let platform: ReturnType<typeof installFakePlatform>;
beforeEach(() => {
  platform = installFakePlatform();
});
afterEach(() => platform.restore());

const textOf = (res: CallToolResult) =>
  res.content
    .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
    .map((c) => c.text)
    .join('\n');

/** Answer one route with `status` and `body` while the rest of the fake platform answers as usual. */
function answering(method: string, path: string, body: unknown, status = 200) {
  const fake = globalThis.fetch;
  let served = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    if ((init?.method ?? 'GET').toUpperCase() === method && url.pathname === `/api/v1${path}`) {
      served += 1;
      return Response.json(body, { status });
    }
    return fake(input as never, init);
  }) as typeof fetch;
  return () => served;
}

const run = async (tool: string, args: Record<string, unknown> = {}) => {
  const { call, close } = await connect();
  const res = await call(tool, args);
  await close();
  return res;
};

const tools = async () => {
  const { client, close } = await connect();
  const list = (await client.listTools()).tools;
  await close();
  return new Map(list.map((t) => [t.name, t]));
};

const mac = (over: Record<string, unknown>) => ({ id: 'vm-1', name: 'mac', os: 'macos', ...over });

describe('a macOS computer that is booting or did not boot', () => {
  it.each(['stopped', 'suspended'])(
    'ends the wait at once on a %s one, which nothing is starting',
    async (status) => {
      const served = answering('GET', '/computers/vm-1', mac({ status }));
      const res = await run('wait_for_computer', { until: 'running', timeout_s: 5 });
      expect(res.isError).toBe(true);
      expect(served()).toBe(1);
      expect(textOf(res)).toContain(`vm-1 is ${status}`);
      expect(textOf(res)).toMatch(
        /If it was just started, .* failed\. start_computer .* tries again/,
      );
      expect(textOf(res)).not.toContain('Gave up');
    },
  );

  it('keeps waiting while it boots', async () => {
    const served = answering('GET', '/computers/vm-1', mac({ status: 'building' }));
    const res = await run('wait_for_computer', { until: 'running', timeout_s: 5 });
    expect(served()).toBeGreaterThan(1);
    expect(textOf(res)).toContain('call again to keep waiting');
  }, 15_000);

  it('is not told to be started by use_computer while it boots', async () => {
    answering('GET', '/computers/vm-1', mac({ status: 'building' }));
    const text = textOf(await run('use_computer', { computer_id: 'vm-1' }));
    expect(text).toContain('It is starting, which can take about five minutes');
    expect(text).toContain('wait_for_computer with timeout_s 300; no second start is needed');
    expect(text).not.toContain('once the copy has finished');
  });

  it.each(['stopped', 'suspended'])(
    'is one to start when use_computer finds it %s',
    async (status) => {
      answering('GET', '/computers/vm-1', mac({ status }));
      const text = textOf(await run('use_computer', { computer_id: 'vm-1' }));
      expect(text).toContain(`It is ${status} — start_computer before driving it`);
      expect(text).not.toContain('did not say whether a start is under way');
    },
  );

  it('is given its boot time in the wait timeout', async () => {
    const schema = (await tools()).get('wait_for_computer')?.inputSchema as {
      properties: Record<string, { description?: string }>;
    };
    expect(schema.properties.timeout_s.description).toContain(
      'Allow 300 for a macOS computer that is booting',
    );
  });
});

describe('what macOS computers refuse', () => {
  const vnc = { url: 'https://desk.example/vnc?token=x', view_url: 'https://desk.example/v' };

  it('sends a control link holder to type_text, not to the clipboard tools', async () => {
    answering('GET', '/computers/vm-1', mac({ status: 'running', vnc }));
    const res = await run('get_desktop_url', { control: true });
    expect(res.isError).toBeFalsy();
    const text = textOf(res);
    expect(text).toContain(
      'read_clipboard, write_clipboard and paste_text are refused there, and no restart changes that',
    );
    expect(text).toContain('Enter text with type_text (ASCII only)');
    expect(text).not.toContain('TO MOVE TEXT');
    expect(text).not.toContain('CLIPBOARD DOES NOT CROSS');
    expect(text).toContain(vnc.url);
  });

  it('keeps the clipboard advice on a Linux computer', async () => {
    answering('GET', '/computers/vm-1', { ...mac({ status: 'running', vnc }), os: 'linux' });
    const text = textOf(await run('get_desktop_url', { control: true }));
    expect(text).toContain('TO MOVE TEXT, use read_clipboard and write_clipboard');
    expect(text).toContain('THE CLIPBOARD DOES NOT CROSS THIS SOCKET');
  });

  it('is not given the desktop connection limits, which every other computer has', async () => {
    const limits = ['At most 16 desktop connections', 'at most 12 of them'];
    const about = (await tools()).get('get_desktop_url')?.description;
    for (const limit of limits) expect(about).toContain(limit);
    expect(about).toContain('These limits do not apply to a macOS computer');
    for (const control of [false, true]) {
      const said = async (os: string) => {
        answering('GET', '/computers/vm-1', { ...mac({ status: 'running', vnc }), os });
        return textOf(await run('get_desktop_url', { control }));
      };
      const [onLinux, onMac] = [await said('linux'), await said('macos')];
      for (const limit of limits) {
        expect(onLinux).toContain(limit);
        expect(onMac).not.toContain(limit);
      }
    }
  });

  it('is said on every tool that is refused there', async () => {
    const byName = await tools();
    for (const name of [
      'read_clipboard',
      'write_clipboard',
      'read_file',
      'write_file',
      'write_file_chunk',
      'get_file_upload',
      'cancel_file_upload',
    ])
      expect(byName.get(name)?.description, name).toMatch(
        /macOS computer,? (which )?refuses it \(reason unsupported_on_macos\)/,
      );
    expect(byName.get('window_action')?.description).toContain('Linux only.');
    const typed = byName.get('type_text')?.inputSchema as {
      properties: Record<string, { description?: string }>;
    };
    expect(typed.properties.text.description).toContain('(a macOS computer refuses both)');
  });

  it('is said in the plugin skill beside its clipboard advice', () => {
    const skill = readFileSync(
      new URL('../plugin/skills/mandala-computer/SKILL.md', import.meta.url),
      'utf8',
    ).replace(/\s+/g, ' ');
    expect(skill).toContain(
      'A macOS computer refuses `read_clipboard`, `write_clipboard` and `paste_text`',
    );
    expect(skill).not.toContain('elsewhere use the clipboard');
  });
});

describe('a capture the platform refused by name', () => {
  const publish = {
    computer_id: 'vm-1',
    path: '/tmp/x',
    expected_size: 0,
    expected_sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  };
  const execution_id = 'exec_0123456789abcdef0123456789abcdef';
  const retain = { computer_id: 'vm-1', execution_id };
  const ARTIFACTS = '/computers/vm-1/artifacts';
  const RETAINED = `/computers/vm-1/executions/${execution_id}/retained-output`;
  // A start already under way is refused with the same word, so both steps are named.
  const NOT_RUNNING =
    'If nothing is starting it, start_computer first; if a start is already under way, wait_for_computer.';

  it.each([
    ['publish_artifact', 409, 'artifact_mismatch', undefined, 'read both again'],
    ['publish_artifact', 409, 'artifact_source_unavailable', 'contention', 'again shortly'],
    ['publish_artifact', 409, 'artifact_source_unavailable', 'unavailable', NOT_RUNNING],
    ['publish_artifact', 409, 'artifact_source_unavailable', undefined, 'do not send it again in'],
    ['publish_artifact', 413, 'artifact_too_large', undefined, 'Raise max_bytes'],
    ['publish_artifact', 404, 'artifact_unavailable', undefined, 'the path'],
    ['publish_artifact', 404, 'execution_unavailable', undefined, 'Check the execution_id'],
    ['publish_artifact', 502, 'capture_source_invalid', undefined, 'after a pause'],
    ['retain_execution_output', 409, 'output_unavailable', 'contention', 'again shortly'],
    ['retain_execution_output', 409, 'output_unavailable', 'unavailable', NOT_RUNNING],
    ['retain_execution_output', 409, 'output_unavailable', undefined, 'do not send it again in'],
    ['retain_execution_output', 404, 'execution_unavailable', undefined, 'Check the execution_id'],
    ['retain_execution_output', 502, 'capture_source_invalid', undefined, 'after a pause'],
  ] as const)(
    '%s %d %s (%s) says nothing was published',
    async (tool, status, code, reason, step) => {
      const artifact = tool === 'publish_artifact';
      const body = { error: 'the platform sentence', code, ...(reason ? { reason } : {}) };
      answering('POST', artifact ? ARTIFACTS : RETAINED, body, status);
      const res = await run(tool, artifact ? publish : retain);
      expect(res.isError).toBe(true);
      const text = textOf(res);
      expect(text).toContain(
        `Retained operation refused (HTTP ${status}): the platform sentence. Nothing was published.`,
      );
      expect(text).toContain(step);
      expect(text).toContain(`"code": "${code}"`);
      expect(text).not.toContain('may have committed');
      expect(text).not.toContain('Do not repeat a capture');
    },
  );

  it.each([
    [504, { error: 'too late', code: 'artifact_timeout' }],
    [502, { error: 'bad gateway' }],
    [409, { error: 'uncoded' }],
    // The code on a status the platform does not send it with.
    [500, { error: 'x', code: 'artifact_mismatch' }],
  ])('leaves a %d %j unconfirmed', async (status, body) => {
    answering('POST', ARTIFACTS, body, status);
    expect(textOf(await run('publish_artifact', publish))).toContain('may have committed');
  });

  it('leaves a delete answered with the same code unconfirmed', async () => {
    const artifact_id = 'art_0123456789abcdef0123456789abcdef';
    answering('DELETE', `${ARTIFACTS}/${artifact_id}`, { code: 'artifact_unavailable' }, 404);
    const text = textOf(await run('delete_artifact', { computer_id: 'vm-1', artifact_id }));
    expect(text).toContain('may have committed');
    expect(text).not.toContain('Nothing was published');
  });
});

describe('a retained change refused before it is sent', () => {
  const publish = {
    computer_id: 'vm-1',
    path: '/tmp/x',
    expected_size: 9 * 1024 * 1024,
    expected_sha256: 'a'.repeat(64),
  };
  const RAISE = 'Raise max_bytes (at most 64 MiB) or publish a smaller file';
  const execution_id = 'exec_0123456789abcdef0123456789abcdef';
  const artifact_id = 'art_0123456789abcdef0123456789abcdef';
  const result_id = 'res_0123456789abcdef0123456789abcdef';

  it.each([
    [
      'publish_artifact',
      publish,
      `expected_size 9437184 is over max_bytes, which is 8388608 (8 MiB) by default. ${RAISE}. Nothing was published.`,
    ],
    [
      'publish_artifact',
      { ...publish, expected_size: 10, max_bytes: 5 },
      `expected_size 10 is over max_bytes, which is 5. ${RAISE}. Nothing was published.`,
    ],
    [
      'publish_artifact',
      { ...publish, expected_size: 1, path: 'rel' },
      'path must be an absolute Linux, Windows drive or UNC path. Nothing was published.',
    ],
    [
      'publish_artifact',
      { ...publish, computer_id: 'a/b' },
      'not a valid computer id. Nothing was p',
    ],
    [
      'retain_execution_output',
      { computer_id: 'a/b', execution_id },
      'not a valid computer id. Nothing was published.',
    ],
    [
      'delete_artifact',
      { computer_id: 'a/b', artifact_id },
      'not a valid computer id. Nothing was deleted.',
    ],
    [
      'delete_result',
      { computer_id: 'a/b', result_id },
      'not a valid computer id. Nothing was deleted.',
    ],
  ])('%s %j says nothing was done', async (tool, args, says) => {
    const fake = globalThis.fetch;
    const sent: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      sent.push(init?.method ?? 'GET');
      return fake(input as never, init);
    }) as typeof fetch;
    const res = await run(tool, args);
    expect(res.isError).toBe(true);
    expect(sent.filter((method) => method !== 'GET')).toEqual([]);
    expect(textOf(res)).toContain('Retained operation not sent: ');
    expect(textOf(res)).toContain(says);
    expect(textOf(res)).not.toContain('may have committed');
  });
});

describe('a retained change whose connection failed', () => {
  const REFUSED = { code: 'ECONNREFUSED', syscall: 'connect' };
  const RESET = { code: 'ECONNRESET', syscall: 'read' };
  const artifact_id = 'art_0123456789abcdef0123456789abcdef';
  const result_id = 'res_0123456789abcdef0123456789abcdef';
  const execution_id = 'exec_0123456789abcdef0123456789abcdef';
  const publish = { path: '/tmp/x', expected_size: 1, expected_sha256: 'a'.repeat(64) };

  /** Every change fails in the connection, as `cause` says. */
  const failing = (cause: { code: string; syscall: string }) => {
    const fake = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if ((init?.method ?? 'GET').toUpperCase() !== 'GET')
        throw new TypeError('fetch failed', { cause: Object.assign(new Error(cause.code), cause) });
      return fake(input as never, init);
    }) as typeof fetch;
  };

  it.each([
    ['publish_artifact', publish, 'published'],
    ['retain_execution_output', { execution_id }, 'published'],
    ['delete_artifact', { artifact_id }, 'deleted'],
    ['delete_result', { result_id }, 'deleted'],
  ])('%s says nothing was done only when it was never sent', async (tool, args, done) => {
    failing(REFUSED);
    const unsent = await run(tool, { computer_id: 'vm-1', ...args });
    expect(unsent.isError).toBe(true);
    expect(textOf(unsent)).toContain('Retained operation not sent: could not reach ');
    expect(textOf(unsent)).toContain(`Nothing was ${done}.`);
    expect(textOf(unsent)).not.toContain('may have committed');

    failing(RESET);
    const lost = await run(tool, { computer_id: 'vm-1', ...args });
    expect(lost.isError).toBe(true);
    expect(textOf(lost)).toContain('may have committed');
    expect(textOf(lost)).not.toContain('Nothing was');
  });
});

describe('SSH on a computer that cannot run it', () => {
  const setting = {
    ...SSH_SETTING,
    enabled: false,
    available: false,
    pending: false,
    key_count: 0,
    keys_pushed: 0,
    error: 'SSH is not supported on macOS computers.',
  };

  it('is not read as a refused setting', async () => {
    answering('GET', '/computers/vm-1/ssh', setting);
    const res = await run('get_computer_ssh');
    expect(res.isError).toBeFalsy();
    expect(textOf(res)).toContain(
      `this computer CANNOT RUN SSH: SSH is not supported on macOS computers.`,
    );
    expect(textOf(res)).not.toContain('REFUSED');
  });

  it('is described on both tools', async () => {
    const byName = await tools();
    expect(byName.get('get_computer_ssh')?.description).toContain('a macOS computer, or one made');
    expect(byName.get('set_computer_ssh')?.description).toContain(
      'A macOS computer does not support SSH: 409, and nothing is stored.',
    );
  });
});

describe('a macOS suspend its guest did not answer', () => {
  const body = { error: 'the guest did not answer', code: 'suspend_failed' };
  const refused = { ...body, suspend_outcome: 'not_started' };
  const suspend = async (answer: Record<string, unknown>, status = 503) => {
    answering('POST', '/computers/vm-1/suspend', answer, status);
    const res = await run('suspend_computer', { idempotency_key: 'key-sent' });
    expect(res.isError).toBe(true);
    return textOf(res);
  };

  it.each([
    [{}, 'without an operation'],
    [{ operation_id: 'op_0123456789abcdef' }, 'naming an operation'],
  ])('is a refusal that did nothing and spent its key (%j, %s)', async (more, _case) => {
    const text = await suspend({ ...refused, ...more });
    expect(text).toContain('Nothing was paused or saved and the computer is still running');
    expect(text).toContain('new idempotency_key (or none)');
    expect(text).not.toContain('key-sent');
    expect(text).not.toContain('same idempotency_key');
    expect(text).not.toContain('unknown');
    expect(text).not.toContain('MAY OR MAY NOT');
    expect(text).not.toContain('may still be carrying out');
  });

  it('claims no state for another refusal that spent its key', async () => {
    const text = await suspend({
      error: 'x',
      suspend_outcome: 'not_started',
      operation_id: 'op_0123456789abcdef',
    });
    expect(text).toContain('refused before it began pausing or saving, but its idempotency_key');
    expect(text).toContain('new idempotency_key (or none)');
    expect(text).toContain('Call get_computer for its state first');
    expect(text).not.toContain('still running');
    expect(text).not.toContain('key-sent');
    expect(text).not.toContain('same idempotency_key');
  });

  it('keeps the same key for a refusal that released it', async () => {
    const text = await suspend({ error: 'x', suspend_outcome: 'not_started' });
    expect(text).toContain('can be sent again with the same idempotency_key');
    expect(text).toContain('key-sent');
  });

  it.each([503, 500])(
    'is still an unknown outcome without suspend_outcome (%i)',
    async (status) => {
      const text = await suspend({ ...body, operation_id: 'op_1' }, status);
      expect(text).toContain('whether it took effect is unknown');
      expect(text).not.toContain('Nothing was paused or saved');
    },
  );
});

describe('a create or clone on a full Mac', () => {
  const full = { error: 'this macOS host holds at most 2 computers', code: 'host_full' };
  const cases: [tool: string, path: string, args: Record<string, unknown>, says: string][] = [
    ['create_computer', '/computers', { template: 'macos' }, 'ask for less ram_mb'],
    ['clone_computer', '/computers/vm-1/clone', {}, 'never the one being cloned'],
    ['clone_snapshot', '/snapshots/snap-1/clone', { snapshot_id: 'snap-1' }, 'delete_snapshots'],
    [
      'clone_snapshot',
      '/snapshots/snap-1/clone',
      { snapshot_id: 'snap-1' },
      "frees its place but only its own ram_mb. If that and the memory already free come to less than the snapshot's ram_mb, the clone is refused again",
    ],
  ];

  it.each(cases)('%s says only deleting one makes room', async (tool, path, args, says) => {
    answering('POST', path, full, 503);
    const res = await run(tool, { ...args, idempotency_key: 'key-sent' });
    expect(res.isError).toBe(true);
    const text = textOf(res);
    expect(text).toContain('NOTHING WAS CREATED');
    expect(text).toContain('waiting, stopping or suspending a computer does not help');
    expect(text).toContain(says);
    expect(text).toContain("without the user's word");
    expect(text).toContain('idempotency_key "key-sent" was released');
    expect(text).not.toContain('after a short wait');
    expect(text).not.toContain('see below for how to resend it');
    expect(text).not.toContain('MAY OR MAY NOT');
  });

  it.each(cases)(
    '%s keeps an unknown outcome that names an operation',
    async (tool, path, args) => {
      answering('POST', path, { ...full, operation_id: 'op_1' }, 503);
      const text = textOf(await run(tool, args));
      expect(text).toContain('whether it took effect is unknown');
      expect(text).not.toContain('NOTHING WAS CREATED');
    },
  );

  const noRoom = 'No hypervisor has room for that computer right now: it needs 8192 MB.';
  const once = 'Resend at most once, and for a macOS template check list_computers first';

  it.each(['No hypervisor can take a new computer right now.', noRoom])(
    'a create refused without a code may be one too: %s',
    async (error) => {
      answering('POST', '/computers', { error }, 503);
      const text = textOf(await run('create_computer', { idempotency_key: 'key-sent' }));
      expect(text).toContain('with the SAME idempotency_key');
      expect(text).toContain(once);
    },
  );

  it.each([
    ['create_computer', '/computers', { template: 'macos' }, 'The control plane is busy.'],
    ['create_computer', '/computers', { template: 'macos' }, `Refused. ${noRoom}`],
    ['clone_computer', '/computers/vm-1/clone', {}, noRoom],
  ])('says so for no other refusal (%s %s %j %s)', async (tool, path, args, error) => {
    answering('POST', path, { error }, 503);
    const text = textOf(await run(tool, args));
    expect(text).toContain('with the SAME idempotency_key');
    expect(text).not.toContain('Resend at most once');
  });

  it('is a known outcome that is not worth repeating', () => {
    const err = new UnavailableError('x', 503, full, undefined, { method: 'POST' });
    expect(macFull(err)).toBe(true);
    expect(outcomeUnknownOn503(err)).toBe(false);
    expect(isTransient(err)).toBe(false);
  });
});

describe('a macOS suspend its host has no disk space for', () => {
  const body = {
    error: "the host has too little free disk to save this computer's session",
    code: 'insufficient_storage',
  };

  it.each([
    [{}, 'without an operation'],
    [{ operation_id: 'op_0123456789abcdef' }, 'naming an operation'],
  ])('is a refusal that did nothing (%j, %s)', async (more, _case) => {
    answering('POST', '/computers/vm-1/suspend', { ...body, ...more }, 507);
    const res = await run('suspend_computer', { idempotency_key: 'key-sent' });
    expect(res.isError).toBe(true);
    const text = textOf(res);
    expect(text).toContain('too little free disk');
    expect(text).toContain('Nothing was paused or saved and the computer is still running');
    expect(text).toContain('new idempotency_key (or none)');
    expect(text).not.toContain('key-sent');
    expect(text).not.toContain('unknown');
    expect(text).not.toContain('may still be carrying out');
  });

  it('leaves another 507 an unknown outcome', async () => {
    answering('POST', '/computers/vm-1/suspend', { error: 'x', operation_id: 'op_1' }, 507);
    expect(textOf(await run('suspend_computer'))).toContain('whether it took effect is unknown');
  });

  it('is described on the tool', async () => {
    expect((await tools()).get('suspend_computer')?.description).toContain(
      'On a macOS computer that is a 507 with code insufficient_storage: nothing was paused or saved',
    );
  });

  it('is the exception to the same-key rule wherever that rule is given', async () => {
    const byName = await tools();
    const key = (tool: string) => {
      const schema = byName.get(tool)?.inputSchema as
        | { properties: Record<string, { description?: string }> }
        | undefined;
      return schema?.properties.idempotency_key.description;
    };
    expect(key('suspend_computer')).toContain('send the same call again with the same key');
    expect(key('suspend_computer')).toContain(
      'after a 507 with code insufficient_storage, or a 503 with code suspend_failed and suspend_outcome: not_started, nothing was paused or saved and the key is spent',
    );
    expect(key('stop_computer')).not.toContain('507');
    for (const file of ['../README.md', '../plugin/skills/mandala-computer/SKILL.md'])
      expect(
        readFileSync(new URL(file, import.meta.url), 'utf8').replace(/\s+/g, ' '),
        file,
      ).toContain(
        'The exceptions are `suspend_computer` refused on a macOS computer with `507` `insufficient_storage`, or with `503` `suspend_failed` and `suspend_outcome: "not_started"`: nothing was paused or saved and the key is spent, so use a new one, or none.',
      );
  });

  it('is not the only refusal the README says spends the key', () => {
    expect(
      readFileSync(new URL('../README.md', import.meta.url), 'utf8').replace(/\s+/g, ' '),
    ).toContain(
      "except on a macOS computer's `503` `suspend_failed`, or a `503` that names an `operation_id`, which spend the key",
    );
  });
});
