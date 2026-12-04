import { callOn } from "./callable";
import { staffFunctions } from "./firebase";

export { ApiError } from "./callable";

export function call<Res = unknown, Req = unknown>(name: string, data?: Req): Promise<Res> {
  return callOn<Res, Req>(staffFunctions(), name, data);
}
