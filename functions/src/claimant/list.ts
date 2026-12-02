// 내 청구 목록 (design 8.1, 10.3 listMyClaims, 1.16). Implemented by the list/tokens work package.
import { z } from "zod";
import { defineCallable } from "../lib/callable";
import { fail } from "../lib/errors";

export const listMyClaimsDef = defineCallable({ schema: z.object({ draftId: z.string().min(1).max(64) }) }, async () => {
  fail("unimplemented", "not_implemented");
});
