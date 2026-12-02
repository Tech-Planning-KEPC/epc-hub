// 지난 청구 정보로 채우기 (design 8.1, 10.3 getClaimantPrefill, 1.16 Q52/Q53). Implemented by the drafts/email work package.
import { z } from "zod";
import { defineCallable } from "../lib/callable";
import { fail } from "../lib/errors";

export const getClaimantPrefillDef = defineCallable({ schema: z.object({ draftId: z.string().min(1).max(64) }) }, async () => {
  fail("unimplemented", "not_implemented");
});
