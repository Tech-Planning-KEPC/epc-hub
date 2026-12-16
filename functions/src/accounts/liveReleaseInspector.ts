// 9.10.2 F 늦은 배포의 확인 ③: read-only view of what is serving in the project, for the nightly drift check.
// Uses three read-only REST calls with the runtime service account (roles: Cloud Functions Viewer, Cloud Run Viewer,
// Firebase Rules Viewer):
//   Cloud Functions v2  functions.get     -> serviceConfig.service (the function's Cloud Run service)
//   Cloud Run v2        services.get      -> trafficStatuses (+ latestReadyRevision for LATEST targets)
//   Firebase Rules v1   releases.get      -> cloud.firestore ruleset name and updateTime
// Never used in tests or in the emulator (rememberSweep injects a fake there, or skips the check).
import { GoogleAuth } from "google-auth-library";
import { REGION } from "../shared/constants";
import type { LiveReleaseInspector, TrafficTarget } from "./rememberSweep";

/** Last path segment ("projects/p/locations/r/services/s/revisions/x" -> "x"): names are compared in short form. */
export const shortName = (n: string | null | undefined) => (n ?? "").split("/").pop() ?? "";

interface RunTrafficStatus {
  type?: string;
  revision?: string;
  percent?: number;
  tag?: string;
}

export function gcpLiveReleaseInspector(projectId: string, region: string = REGION): LiveReleaseInspector {
  const auth = new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/cloud-platform"] });
  const get = async <T>(url: string): Promise<T> => {
    const client = await auth.getClient();
    const res = await client.request<T>({ url, method: "GET", timeout: 20_000 });
    return res.data;
  };
  return {
    async functionTraffic(functionName: string): Promise<TrafficTarget[]> {
      const fn = await get<{ serviceConfig?: { service?: string } }>(
        `https://cloudfunctions.googleapis.com/v2/projects/${projectId}/locations/${region}/functions/${functionName}`,
      );
      const service = fn.serviceConfig?.service;
      if (!service) throw new Error("no Cloud Run service");
      const svc = await get<{ trafficStatuses?: RunTrafficStatus[]; latestReadyRevision?: string }>(`https://run.googleapis.com/v2/${service}`);
      return (svc.trafficStatuses ?? []).map((t) => ({
        revision: shortName(t.revision || (t.type === "TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST" ? svc.latestReadyRevision : "")),
        percent: t.percent ?? 0,
        tag: t.tag || null,
      }));
    },
    async rulesRelease() {
      const r = await get<{ rulesetName?: string; updateTime?: string }>(
        `https://firebaserules.googleapis.com/v1/projects/${projectId}/releases/cloud.firestore`,
      );
      return { ruleset: r.rulesetName ?? "", updateTime: r.updateTime ?? "" };
    },
  };
}
