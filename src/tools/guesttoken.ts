import { z } from 'zod';
import { guarded, refused, said } from '../format.js';
import * as P from '../paths.js';
import type { Registrar } from './types.js';

/**
 * Guest identity tokens: whether programs on a computer may fetch a short-lived
 * token that calls the API as that computer, with no API key on its disk.
 *
 * Only the switch is a tool. The token itself is fetched from inside the
 * computer, at an address only the guest reaches, and is never handled here;
 * neither tool answers one.
 */

const idArg = {
  computer_id: z
    .string()
    .optional()
    .describe('Which computer. Defaults to the one selected with use_computer.'),
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

const shapeOf = (v: unknown): string =>
  v === undefined ? 'no body at all' : v === null ? 'null' : Array.isArray(v) ? 'a list' : typeof v;

const count = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

type Setting = { enabled: boolean; active_tokens: number; token_url: string };

/** The setting, or undefined for any body that is not one. */
function settingOf(body: unknown): Setting | undefined {
  if (!isRecord(body)) return undefined;
  if (typeof body.enabled !== 'boolean' || !count(body.active_tokens)) return undefined;
  if (typeof body.token_url !== 'string' || !body.token_url) return undefined;
  return { enabled: body.enabled, active_tokens: body.active_tokens, token_url: body.token_url };
}

const tokens = (n: number) => `${n} unexpired guest token${n === 1 ? '' : 's'}`;

/** Said with the setting, whose answer does not name the computer's OS. */
const NOT_ON_MACOS =
  'If this computer runs macOS, this setting has no effect: nothing answers that address there and a connection to it times out, so use an API key limited to the computer instead.';

function settingLine(id: string, s: Setting): string {
  return s.enabled
    ? `Guest tokens are ON for ${id}: programs on it may fetch one from ${s.token_url} with the header Mandala-Metadata: true. It holds ${tokens(s.active_tokens)}. ${NOT_ON_MACOS}`
    : `Guest tokens are OFF for ${id}: programs on it cannot fetch one (the address answers 403 with reason "disabled", or times out on a macOS computer, where guest tokens never work). It holds ${tokens(s.active_tokens)}.`;
}

const ABOUT =
  'A guest token lets a program running on the computer call this API as that computer, with no API key on its disk: fetched from inside the computer, it works for one hour, reaches only that computer, at no more than the member role: that computer’s own calls, plus whoami and the computer listing (narrowed to it); every other account call answers 403. Even on its own computer it may not delete, resize, clone, move or re-workspace the computer, change its bound secrets or credential gateway bindings, run the hosted agent or its schedules, change this setting, open or renew a browser connection, change the SSH setting, run a command (exec), send input, write or upload a file, or create a public URL, SSH key or webhook: those answer 403, so a program that needs them uses an API key. It may read the computer, including which secrets and gateway bindings it has (not their values). Not on a macOS computer: nothing answers the token address there and a connection to it times out, so its programs cannot fetch a token; the setting still reads as on by default, and can be changed, but has no effect. A program there needs an API key limited to that computer. A token ends after an hour, and earlier when it is revoked or this switch goes off; when the computer is deleted, lost or moved; when someone on the account is removed, suspended, changes role or is held by required two-factor authentication; when a leaked credential is revoked with rotation; when support access opens or a control share of the computer is made; when an API key or connected app that could reach the computer is revoked or the key expires, whichever comes first (none is issued there for ten minutes after); when an SSH key that could log in to the computer is removed (none is issued there for ten minutes after); and when 16 newer tokens have been issued to the same computer, since it keeps at most 16 and drops the oldest at once, so forcing refreshes can end a token another program still holds. After a 401 with the token, fetch a new one with the header Mandala-Metadata-Refresh: true as well. A copy taken off the computer works from anywhere until it ends.';

export const registerGuestTokens: Registrar = (server, session) => {
  server.registerTool(
    'get_guest_token_setting',
    {
      title: 'Read whether a computer may fetch guest tokens',
      description: `Whether programs on a computer may fetch guest identity tokens, how many unexpired ones it holds, and the address inside the computer they are fetched from. Never answers a token. ${ABOUT} On by default. Anyone on the account may read it.`,
      inputSchema: idArg,
      annotations: { readOnlyHint: true },
    },
    ({ computer_id }, extra) =>
      guarded(async () => {
        const id = session.resolve(computer_id);
        const body = await session.api
          .with(extra.signal)
          .json<unknown>('GET', P.computerAction(id, 'guest-token'));
        const setting = settingOf(body);
        if (!setting) {
          return refused(
            `GET /computers/${id}/guest-token answered with ${shapeOf(body)}, not a guest-token setting. Whether guest tokens are on is unknown.`,
            body,
          );
        }
        return said(settingLine(id, setting), body);
      }),
  );

  server.registerTool(
    'set_guest_token_setting',
    {
      title: 'Turn guest tokens on or off for a computer',
      description: `Turn guest identity tokens on or off for a computer. ${ABOUT} enabled: false stops programs on it fetching tokens and REVOKES EVERY ONE IT HOLDS at once (they answer 401 from the next request), so a program on the computer relying on one stops working; the answer says how many were revoked. Use it when a token may have leaked, or when the user wants none issued. enabled: true lets it fetch them again. Owners only (403 otherwise), and never from a guest token.`,
      inputSchema: {
        ...idArg,
        enabled: z
          .boolean()
          .describe(
            'true to let programs on the computer fetch guest tokens, false to stop them and revoke every token it holds.',
          ),
      },
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    ({ computer_id, enabled }, extra) =>
      guarded(async () => {
        const id = session.resolve(computer_id);
        const body = await session.api
          .with(extra.signal)
          .json<unknown>('PUT', P.computerAction(id, 'guest-token'), { body: { enabled } });
        const setting = settingOf(body);
        const revoked = isRecord(body) ? body.revoked : undefined;
        if (!setting || !count(revoked)) {
          return refused(
            `PUT /computers/${id}/guest-token answered with ${shapeOf(body)}, not a guest-token setting and revoked count. THE CHANGE MAY HAVE BEEN MADE — get_guest_token_setting says whether it was.`,
            body,
          );
        }
        if (setting.enabled !== enabled) {
          return refused(
            `Asked to turn guest tokens ${enabled ? 'on' : 'off'}, and the platform answered that they are ${setting.enabled ? 'on' : 'off'}. Nothing here assumes which is true — call get_guest_token_setting.`,
            body,
          );
        }
        const what = enabled
          ? 'Programs on it may fetch guest tokens again, unless it runs macOS.'
          : `${revoked === 0 ? 'No token was revoked' : `${revoked} token${revoked === 1 ? ' was' : 's were'} revoked`}; programs on it can no longer fetch one.`;
        return said(`${settingLine(id, setting)} ${what}`, body);
      }),
  );
};
