import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X, ScanLine } from "lucide-react";

type NativeDetector = { detect(video: HTMLVideoElement): Promise<Array<{ rawValue: string }>> };
declare global {
  interface Window { BarcodeDetector?: new () => NativeDetector }
}

export function BarcodeScannerModal({
  onDetected,
  onClose,
  continuous = false,
  feedback,
}: {
  onDetected: (code: string) => void | Promise<void>;
  continuous?: boolean;
  feedback?: string;
  onClose: () => void;
}) {
  const handler = useRef(onDetected);
  handler.current = onDetected;
  const videoRef = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    let closed = false;
    let stream: MediaStream | undefined;
    let timer: ReturnType<typeof setTimeout>;
    const stopCamera = () => {
      stream?.getTracks().forEach(track => track.stop());
      if (video.srcObject === stream) video.srcObject = null;
    };

    async function start(preview: HTMLVideoElement) {
      let detector: NativeDetector | undefined;
      try {
        if (window.BarcodeDetector) detector = new window.BarcodeDetector();
      } catch { /* Some browsers expose an unavailable detector. */ }
      const loadReader = async () => new (await import("@zxing/browser")).BrowserMultiFormatReader();
      let reader: Awaited<ReturnType<typeof loadReader>> | undefined;
      // Start the camera permission prompt and decoder download independently.
      const camera = navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } },
      }).then(result => {
        stream = result;
        if (closed) { stopCamera(); return; }
        preview.srcObject = result;
        return preview.play();
      });
      await Promise.all([camera, detector ? undefined : loadReader().then(result => { reader = result; })]);
      if (closed) return;

      const canvas = document.createElement("canvas");
      const context = canvas.getContext("2d", { willReadFrequently: true });
      if (!context) throw new Error("canvas unavailable");
      let attempt = 0, last = "", absentSince = 0;
      async function scan() {
        if (closed) return;
        let code = "";
        let checkedWholeFrame = Boolean(detector);
        if (preview.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && preview.videoWidth) {
          attempt++;
          if (detector) {
            try { code = (await detector.detect(preview))[0]?.rawValue || ""; }
            catch { detector = undefined; }
          }
          // A native detector may support only some symbologies. Also try the software reader.
          if (!code && !closed && (!detector || attempt % 8 === 0)) {
            reader ??= await loadReader();
            if (closed) return;
            const width = preview.videoWidth, height = preview.videoHeight;
            const crop = attempt % 4 !== 0;
            checkedWholeFrame = !crop;
            const w = crop ? Math.round(width * 0.9) : width;
            const h = crop ? Math.round(height * 0.48) : height;
            if (canvas.width !== w) canvas.width = w;
            if (canvas.height !== h) canvas.height = h;
            context!.drawImage(preview, (width - w) / 2, (height - h) / 2, w, h, 0, 0, w, h);
            try {
              code = reader.decodeFromCanvas(canvas).getText();
              // Keep using the reader that recognised this label, including on repeat scans.
              if (code) detector = undefined;
            }
            catch { /* No readable barcode in this frame. */ }
          }
          if (closed) return;
          if (code) {
            absentSince = 0;
            if (last !== code) {
              last = code;
              if (!continuous) stopCamera();
              await handler.current(code);
              if (!continuous || closed) return;
            }
          } else {
            absentSince ||= performance.now();
            if (checkedWholeFrame && performance.now() - absentSince >= 350) last = "";
          }
        }
        if (!closed) timer = setTimeout(() => void scan().catch(fail), 80);
      }
      await scan();
    }
    function fail() {
      if (closed) return;
      closed = true;
      stopCamera();
      setError("Не удалось запустить сканер. Проверьте доступ к камере и откройте сканер ещё раз.");
    }
    void start(video).catch(fail);
    return () => {
      closed = true;
      clearTimeout(timer);
      stopCamera();
    };
  }, [continuous]);

  return createPortal(
    <div className="fixed inset-0 z-[200] bg-black/90 flex flex-col items-center justify-center p-4">
      <button
        onClick={onClose}
        className="absolute top-4 right-4 text-white/80 hover:text-white"
        aria-label="Закрыть сканер"
      >
        <X size={28} />
      </button>
      <div className="flex items-center gap-2 text-white font-semibold mb-3">
        <ScanLine size={18} className="text-gold" /> Наведите камеру на штрихкод
      </div>
      {continuous && <div role="status" className="text-sm text-white mb-2">{feedback || "Предъявляйте этикетки по одной"}</div>}
      {error ? (
        <div className="text-amber-300 text-sm max-w-xs text-center">{error}</div>
      ) : (
        <div className="relative w-full max-w-md">
          <video ref={videoRef} className="block w-full rounded-lg border border-white/20" muted playsInline autoPlay />
          <div aria-hidden="true" className="pointer-events-none absolute inset-x-[5%] inset-y-[26%] rounded border border-white/60" />
        </div>
      )}
      <button
        onClick={onClose}
        className="mt-6 text-mute hover:text-white text-sm underline underline-offset-2"
      >
        Отмена
      </button>
    </div>,
    document.body
  );
}
