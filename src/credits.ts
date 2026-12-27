import { z } from 'zod';
import { Api, type ApiOptions } from './api.js';
import * as P from './paths.js';

/**
 * The account's AI credits, and the one decision this server makes from them:
 * whether `run_agent` is offered to a session that has no model key (OPL-5866).
 *
 * Without a model key the platform runs an agent on the account's own Mandala
 * AI credits. It admits such a run only when the account is not frozen and has
 * enough available for the first model call (about $0.03 on claude-sonnet-5-5,
 * the default, or $0.06 on claude-opus-5-5 with a short prompt, more with a
 * long one), and refuses it otherwise with a 402 before anything runs. A tool a
 * model can see is a tool it will try, so `run_agent` is registered for a
 * key-less session only when `GET /credits` says a first call on the default
 * model with a short prompt would be admitted — and not when the read fails, is
 * refused, or answers something this server cannot read. Failing closed costs a
 * session the tool; failing open costs it a tool that refuses every call.
 */

// .int() admits only safe integers, so an amount past 2^53 is refused.
const micros = z.number().int();
const amount = micros.nonnegative();
const instant = z.string().min(1);

/** `GET /credits`, as the platform documents it. Unknown fields are dropped. */
export const creditsSchema = z.object({
  balance_micros: amount,
  available_micros: micros,
  held_micros: amount,
  debt_micros: amount,
  frozen: z.boolean(),
  // Pay as you go (OPL-6261). Optional: a platform that predates it sends none.
  billing_mode: z.string().min(1).optional(),
  burn_micros_per_hour: amount.nullable().optional(),
  runway_seconds: amount.nullable().optional(),
  grant: z
    .object({
      period_start: instant,
      period_end: instant,
      granted_micros: amount,
      used_micros: amount,
    })
    .nullable(),
  lots: z.array(
    z.object({
      id: z.string().min(1),
      kind: z.string().min(1),
      amount_micros: amount,
      remaining_micros: amount,
      expires_at: instant,
      created_at: instant,
    }),
  ),
  entries: z.array(
    z.object({
      id: amount,
      lot_id: z.string().nullable(),
      kind: z.string().min(1),
      amount_micros: amount,
      debt_micros: amount,
      model: z.string().nullable(),
      run_id: z.string().nullable(),
      step: amount.nullable(),
      created_at: instant,
    }),
  ),
  next_before: amount.nullable(),
});
export type Credits = z.infer<typeof creditsSchema>;

/**
 * What must be available for a funded run to be offered: $0.03, in micros, the
 * documented approximate cost of a first model call on the default model with a
 * short prompt. The platform refuses with a 402 a run whose first call (its
 * input and a short answer) the credit does not cover. That is about $0.06 on
 * claude-opus-5-5, and more on either model with a long prompt, so a run can
 * still be refused above this. Not the smallest `max_cost_usd`, which is a
 * separate number: $0.25.
 */
export const FUNDED_RUN_MINIMUM_MICROS = 30_000;

/**
 * How long the check may hold up a session's start. It runs before the
 * session's tools are registered, so a platform that does not answer delays the
 * client's initialize by this much at most, and then the answer is no.
 */
export const CREDITS_CHECK_TIMEOUT_MS = 5_000;

/** Whether a credits record says a funded run is worth offering now. */
export function fundedCredits(credits: Credits): boolean {
  return !credits.frozen && credits.available_micros >= FUNDED_RUN_MINIMUM_MICROS;
}

/**
 * Ask the platform, on this key, whether a run without a model key is worth
 * offering. `false` on any failure: a refusal (a workspace-scoped key is
 * refused this account-wide read), an error, a timeout, or a record that does
 * not parse.
 *
 * Always the caller's own key. The hosted transport calls this per session with
 * the bearer that session arrived with, so one account's credits are never
 * offered to another, and an operator's key is never involved.
 */
export async function fundedAccount(
  apiKey: string,
  baseUrl: string | undefined,
  options: ApiOptions = {},
  {
    timeoutMs = CREDITS_CHECK_TIMEOUT_MS,
    signal,
  }: {
    timeoutMs?: number;
    /** Ends the read early, as a no: the hosted transport's caller went away. */
    signal?: AbortSignal;
  } = {},
): Promise<boolean> {
  try {
    const deadline = AbortSignal.timeout(timeoutMs);
    const api = new Api(
      apiKey,
      baseUrl,
      signal ? AbortSignal.any([deadline, signal]) : deadline,
      options,
    );
    // One journal entry, the fewest the route allows: only the summary matters.
    const parsed = creditsSchema.safeParse(
      await api.json('GET', P.CREDITS, { query: { limit: 1 } }),
    );
    return parsed.success && fundedCredits(parsed.data);
  } catch {
    return false;
  }
}

/** Micros as dollars, to the cent, for a sentence; the record keeps the exact figure. */
export const dollars = (value: number): string =>
  `${value < 0 ? '-' : ''}$${(Math.abs(value) / 1_000_000).toFixed(2)}`;

/**
 * The top-up page a refusal names, as an absolute URL, or `undefined`.
 *
 * Only a `402` carrying `top_up_url` is "this account's AI credits ran out"; a
 * 402 without one on an agent route is the model provider's billing error for
 * the configured key. The platform sends the page as a path on its own site, so
 * it is resolved against the API's origin. Anything that does not resolve to an
 * http(s) URL is not offered.
 */
export function topUpUrl(status: unknown, body: unknown, baseUrl: string): string | undefined {
  if (status !== 402 || body === null || typeof body !== 'object' || Array.isArray(body))
    return undefined;
  const raw = (body as Record<string, unknown>).top_up_url;
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    const url = new URL(raw.trim(), baseUrl);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}
