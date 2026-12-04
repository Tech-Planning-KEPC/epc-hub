import { useRef, useState, type PointerEvent } from "react";
import { Button } from "../../ui";
import "./signature.css";

const WIDTH = 800;
const HEIGHT = 320;

export function SignatureCanvas({ onChange, disabled }: { onChange: (pngBase64: string | null) => void; disabled?: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const active = useRef<number | null>(null);
  const last = useRef<{ x: number; y: number } | null>(null);
  const touched = useRef(false);
  const [dirty, setDirty] = useState(false);

  function point(e: PointerEvent<HTMLCanvasElement>) {
    const { left, top, width, height } = e.currentTarget.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(WIDTH, (e.clientX - left) * WIDTH / width)),
      y: Math.max(0, Math.min(HEIGHT, (e.clientY - top) * HEIGHT / height)),
    };
  }

  function start(e: PointerEvent<HTMLCanvasElement>) {
    if (disabled || active.current !== null || e.button !== 0) return;
    active.current = e.pointerId;
    last.current = point(e);
    e.currentTarget.setPointerCapture(e.pointerId);
  }

  function draw(e: PointerEvent<HTMLCanvasElement>) {
    if (active.current !== e.pointerId || !last.current) return;
    const ctx = e.currentTarget.getContext("2d");
    if (!ctx) return;
    const next = point(e);
    if (next.x === last.current.x && next.y === last.current.y) return;
    ctx.strokeStyle = "#111";
    ctx.lineWidth = 5;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.beginPath();
    ctx.moveTo(last.current.x, last.current.y);
    ctx.lineTo(next.x, next.y);
    ctx.stroke();
    last.current = next;
    touched.current = true;
    setDirty(true);
  }

  function stop(e: PointerEvent<HTMLCanvasElement>) {
    if (active.current !== e.pointerId) return;
    if (e.type === "pointerup") draw(e);
    active.current = null;
    last.current = null;
    if (touched.current) onChange(e.currentTarget.toDataURL("image/png").split(",")[1]);
  }

  function clear() {
    canvas.current?.getContext("2d")?.clearRect(0, 0, WIDTH, HEIGHT);
    touched.current = false;
    setDirty(false);
    onChange(null);
  }

  return <div className="signature-pad">
    <canvas
      ref={canvas} width={WIDTH} height={HEIGHT} className="signature-canvas" aria-label="서명 입력 영역"
      onPointerDown={start} onPointerMove={draw} onPointerUp={stop} onPointerCancel={stop} onLostPointerCapture={stop}
    />
    <Button variant="secondary" onClick={clear} disabled={disabled || !dirty}>지우고 다시 쓰기</Button>
  </div>;
}
