import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect, installFakePlatform } from './harness.js';

// OPL-3767 on the platform, OPL-3783 here. `snapshot_schedule` says when
// automatic snapshots are TAKEN and deliberately has no field for how long they
// survive — so a model that had just set a nightly schedule could not answer
// "will this still be there next month" except by watching snapshots vanish.
//
// The arithmetic is the platform's. What is pinned here is the SENTENCE, because
// on this surface the sentence is the product: a model reads the text before it
// reads the JSON, and three integers do not say what they select. Two ways to
// get it wrong, both of which would read as fine:
//
//   - printing a zero tier as "0 monthly", which sounds like a promise about
//     monthlies rather than a tier that is switched off
//   - turning an all-zero window into a claim about existing snapshots, which
//     the platform itself refuses to make: the same three zeroes mean "your plan
//     grants no retained history" as an entitlement and "never reap" as a daemon
//     policy, and this server is not the layer that gets to pick

const textOf = (res: CallToolResult) =>
  res.content
    .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
    .map((c) => c.text)
    .join('\n');

const answering = (body: Record<string, unknown>) =>
  (async () =>
    new Response(JSON.stringify(body), {
      headers: { 'Content-Type': 'application/json' },
    })) as typeof fetch;

describe('get_retention', () => {
  let platform: ReturnType<typeof installFakePlatform>;
  beforeEach(() => {
    platform = installFakePlatform();
  });
  afterEach(() => platform.restore());

  it('asks the account-scoped route and names every tier that is on', async () => {
    const { call, close } = await connect();
    const res = await call('get_retention', {});
    const asked = platform.calls.find((c) => c.path === '/retention');
    // No id and no query: the window belongs to the account, so a per-computer
    // path would be asking a question this API does not have an answer for.
    expect(asked).toBeDefined();
    expect(asked!.path).toBe('/retention');
    const text = textOf(res);
    expect(text).toContain('7 daily');
    expect(text).toContain('4 weekly');
    expect(text).toContain('12 monthly');
    // The two things a model acts wrongly on without: that a period is one that
    // CONTAINS a capture, and that snapshots taken by hand are not touched.
    expect(text).toContain('THAT HAVE ONE');
    expect(text).toMatch(/by hand are never aged out/);
    // Never aged out is not permanent.
    expect(text).toContain('an account out of balance for 30 days may still');
    expect(text).not.toContain('never removed automatically');
    await close();
  });

  // The window a variant of the platform answers with. Swapped in over the fake
  // rather than through it, which is how usage.test.ts reads its own variants:
  // installFakePlatform serves one fixture, and these two cases are about the
  // shapes it does not carry.
  const readResult = async (window: Record<string, unknown>) => {
    const restore = globalThis.fetch;
    globalThis.fetch = answering(window);
    try {
      const { call, close } = await connect();
      const result = await call('get_retention', {});
      await close();
      return result;
    } finally {
      globalThis.fetch = restore;
    }
  };

  const read = async (window: Record<string, unknown>) => textOf(await readResult(window));

  it('leaves a tier that is off out of the sentence rather than printing a zero', async () => {
    const text = await read({ daily: 7, weekly: 0, monthly: 0 });
    expect(text).toContain('7 daily');
    expect(text).not.toContain('0 weekly');
    expect(text).not.toContain('0 monthly');
  });

  it('says an all-zero window grants nothing, without claiming what happens next', async () => {
    const text = await read({ daily: 0, weekly: 0, monthly: 0 });
    expect(text).toContain('no retained automatic history');
    // Deliberately absent: any claim that existing snapshots are deleted, or
    // that they are kept forever. The platform's own reference stops here too,
    // because the same three zeroes mean opposite things as an entitlement and
    // as a daemon policy.
    expect(text).not.toMatch(/kept forever|deleted/);
    expect(text).not.toContain('never removed automatically');
  });

  it('describes what can still remove a snapshot, without promising that one is permanent', async () => {
    const { client, close } = await connect();
    const tool = (await client.listTools()).tools.find((t) => t.name === 'get_retention');
    await close();
    expect(tool?.description).not.toContain('never removed automatically');
    expect(tool?.description).toContain('balance has been used up for 30 days');
    expect(tool?.description).toContain('smaller paid plan applies the smaller window at once');
  });

  it.each([
    ['a missing tier', { daily: 7, weekly: 4 }],
    ['a tier with the wrong type', { daily: '7', weekly: 4, monthly: 12 }],
    ['a negative tier', { daily: -1, weekly: 4, monthly: 12 }],
    ['a fractional tier', { daily: 7.5, weekly: 4, monthly: 12 }],
    ['an unsafe integer tier', { daily: Number.MAX_SAFE_INTEGER + 1, weekly: 4, monthly: 12 }],
  ])('refuses %s rather than reporting a different policy', async (_case, window) => {
    const result = await readResult(window);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/retention policy|could not be read/i);
    expect(textOf(result)).not.toContain('no retained automatic history');
  });
});

describe('snapshot_schedule', () => {
  let platform: ReturnType<typeof installFakePlatform>;
  beforeEach(() => {
    platform = installFakePlatform();
  });
  afterEach(() => platform.restore());

  it('says the nightly snapshot is off when the set turned it off', async () => {
    // `enabled` is a required field of `set` and the sentence never read it, so
    // a call that stopped automatic backups answered "Snapshot scheduled for
    // 03:00 UTC" — the opposite of what it had just done, in the line a model
    // acts on, and with a real hour in it, which is what made it believable.
    const { call, close } = await connect();
    const text = textOf(await call('snapshot_schedule', { set: { enabled: false, hour: 3 } }));
    expect(text).toContain('DISABLED');
    expect(text).not.toMatch(/^Snapshot scheduled/);
    // The hour is still stored, so it is worth naming rather than leaving a
    // model to call again to find out what it would have run at.
    expect(text).toContain('03:00 UTC');
    await close();
  });

  it('still says when the snapshot is scheduled for a set that turned it on', async () => {
    const { call, close } = await connect();
    const text = textOf(
      await call('snapshot_schedule', { set: { enabled: true, hour: 3, minute: 30 } }),
    );
    expect(text).toContain(
      'Snapshot scheduled for 03:30 UTC, starting from the next window: if that time has already passed today, the first is tomorrow.',
    );
    expect(text).not.toContain('DISABLED');
    await close();
  });

  // A schedule that reads enabled while the account's policy turns schedules
  // off takes no snapshots: GET answers the saved setting, the hosts skip it.
  const withPolicy = (policy: Response | (() => Response)) => {
    const base = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (new URL(String(input)).pathname.endsWith('/account/policy'))
        return typeof policy === 'function' ? policy() : policy.clone();
      return base(input as never, init);
    }) as typeof fetch;
  };
  const policyBody = (extra: Record<string, unknown>) =>
    Response.json({
      disable_agent: false,
      disable_snapshot_schedules: false,
      require_mfa: false,
      locked_by_operator: [],
      pending: {},
      ...extra,
    });

  it('says no automatic snapshots are taken while the policy turns schedules off', async () => {
    withPolicy(policyBody({ disable_snapshot_schedules: true }));
    const { call, close } = await connect();
    const res = await call('snapshot_schedule', {});
    await close();
    expect(res.isError).toBeFalsy();
    const text = textOf(res);
    expect(text).toContain('saved for 04:00 UTC');
    expect(text).toContain('NO automatic snapshots are being taken');
    expect(text).toContain('Settings, under Policies');
    expect(text).toContain('"enabled": true');
  });

  it('says the pause is still reaching some hosts while it is pending', async () => {
    withPolicy(
      policyBody({ disable_snapshot_schedules: true, pending: { disable_snapshot_schedules: 2 } }),
    );
    const { call, close } = await connect();
    const text = textOf(await call('snapshot_schedule', {}));
    await close();
    expect(text).toContain('NO automatic snapshots are being taken');
    expect(text).toContain('still reaching');
  });

  it('leaves the schedule plain when the policy allows schedules', async () => {
    withPolicy(policyBody({}));
    const { call, close } = await connect();
    const text = textOf(await call('snapshot_schedule', {}));
    await close();
    expect(text).not.toContain('NO automatic snapshots');
    expect(text).toContain('"enabled": true');
  });

  it('leaves the schedule plain when the policy cannot be read', async () => {
    withPolicy(() => Response.json({ error: 'owners only' }, { status: 403 }));
    const { call, close } = await connect();
    const res = await call('snapshot_schedule', {});
    await close();
    expect(res.isError).toBeFalsy();
    expect(textOf(res)).not.toContain('NO automatic snapshots');
    expect(textOf(res)).toContain('"enabled": true');
  });

  it('describes enabled as the saved setting, not a promise', async () => {
    const { client, close } = await connect();
    const tool = (await client.listTools()).tools.find((t) => t.name === 'snapshot_schedule');
    await close();
    expect(tool?.description).toContain('SNAPSHOT_SCHEDULES_DISABLED_BY_POLICY');
    expect(tool?.description).toContain('not a promise');
  });
});
