import { useEffect, useRef, useState, type ComponentType } from "react";
import { Button, Sheet } from "../../../ui";
import { useT } from "../../../i18n";
import { finishTiming } from "../../../lib/performance";
import type { ScannerProps } from "./Scanner";

type ScannerModule = { default: ComponentType<ScannerProps> };

export function ScannerEntry(p: ScannerProps & { receivedAt: number; revision: boolean; publicDevice: boolean }) {
  const t = useT();
  const [attempt, setAttempt] = useState(0);
  const [confirmReload, setConfirmReload] = useState(false);
  const [load, setLoad] = useState<ScannerModule | "error" | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const measuredPreview = useRef(false);
  const reportPreview = () => {
    if (measuredPreview.current) return;
    measuredPreview.current = true;
    finishTiming("photo-preview", p.receivedAt);
  };

  useEffect(() => {
    const url = URL.createObjectURL(p.initialFile);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [p.initialFile]);

  useEffect(() => {
    let active = true;
    import("./Scanner").then(
      (module) => { if (active) setLoad(module); },
      () => { if (active) setLoad("error"); },
    );
    return () => { active = false; };
  }, [attempt]);

  // Keep the loading sheet until the local preview has mounted, even if the module was cached.
  if (load && load !== "error" && preview) {
    const { default: Scanner } = load;
    return <Scanner {...p} initialPreview={preview} onInitialPreview={reportPreview} />;
  }

  return (
    <Sheet
      open
      title={t("rc.scan")}
      onCancel={p.onClose}
      cancelLabel={t("kit.close")}
      footer={load === "error" ? (
        <>
          <Button onClick={() => p.onDone([p.initialFile])}>{t("sc.useOriginal")}</Button>
          <Button variant="text" onClick={() => { setLoad(null); setAttempt((n) => n + 1); }}>{t("c.retry")}</Button>
          <Button variant="text" onClick={() => confirmReload ? window.location.reload() : setConfirmReload(true)}>{t("module.reload")}</Button>
          <Button variant="text" onClick={p.onClose}>{t("kit.close")}</Button>
        </>
      ) : undefined}
    >
      {preview && <img src={preview} alt={t("sc.original")} style={{ display: "block", maxWidth: "100%", maxHeight: "48vh", objectFit: "contain", marginInline: "auto" }} onLoad={reportPreview} />}
      <p role="status">{t(load === "error" ? "module.failed" : "rc.scannerLoading")}</p>
      {load === "error" && confirmReload && <p role="alert">
        {t(p.revision ? "module.tokenRecovery" : p.publicDevice ? "module.sharedRecovery" : "module.newRecovery")}
      </p>}
    </Sheet>
  );
}
