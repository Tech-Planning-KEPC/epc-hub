// Callable wrapper: region, App Check mode, secrets, input validation with zod (design.md 10.1.5).
import { onCall, type CallableOptions, type CallableRequest } from "firebase-functions/v2/https";
import type { z } from "zod";
import { REGION } from "../shared/constants";
import { LINK_SIGNING_KEY } from "./links";
import { invalid } from "./errors";
import { assertSessionJudgmentVersion } from "./session";

/**
 * App Check: monitor mode first 2 weeks (design 10.3), then enforce via APP_CHECK_ENFORCE=true at deploy time.
 * Tests call `handler` directly, bypassing this wrapper.
 */
const enforceAppCheck = process.env.APP_CHECK_ENFORCE === "true";

export interface DefineCallableOptions<S extends z.ZodTypeAny> {
  schema: S;
  /** Extra runtime options (memory, timeout, serviceAccount, secrets...). */
  options?: Partial<CallableOptions>;
  /** Public claimant endpoints get App Check (when enforced). Staff endpoints too; default true. */
  appCheck?: boolean;
}

export type Handler<S extends z.ZodTypeAny, R> = (data: z.infer<S>, req: CallableRequest<unknown>) => Promise<R>;

export function parseInput<S extends z.ZodTypeAny>(schema: S, data: unknown): z.infer<S> {
  const r = schema.safeParse(data ?? {});
  if (!r.success) invalid("invalid_input", "입력값이 올바르지 않습니다.", { issues: r.error.issues.slice(0, 10) as any });
  return r.data as z.infer<S>;
}

/**
 * Define a callable. Returns `{ fn, handler }`: export `fn` from the module index; tests call `handler(req)`.
 */
export function defineCallable<S extends z.ZodTypeAny, R>(opts: DefineCallableOptions<S>, impl: Handler<S, R>) {
  const handler = async (req: CallableRequest<unknown>): Promise<R> => {
    // 9.10.2 F: a build deployed with another session judgment version refuses every call.
    assertSessionJudgmentVersion();
    return impl(parseInput(opts.schema, req.data), req);
  };
  const fn = onCall(
    {
      region: REGION,
      enforceAppCheck: (opts.appCheck ?? true) && enforceAppCheck,
      secrets: [LINK_SIGNING_KEY],
      ...opts.options,
    },
    handler,
  );
  return { fn, handler };
}
