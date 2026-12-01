import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X, ScanLine } from "lucide-react";

// Модалка сканера штрихкода через камеру устройства. @zxing/browser грузится
// лениво (динамический импорт), чтобы не раздувать основной бандл — камера
// нужна редко, а библиотека декодера довольно тяжёлая.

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
    let controls: { stop: () => void } | undefined;
    let stopped = false;
    let cancelled = false;

    (async () => {
      try {
        const { BrowserMultiFormatReader } = await import("@zxing/browser");
        const reader = new BrowserMultiFormatReader(undefined, { delayBetweenScanAttempts: 90, delayBetweenScanSuccess: 100 });
        if (cancelled || !videoRef.current) return;
        let last = "", absentSince = 0, busy = false;
        controls = await reader.decodeFromConstraints({audio:false,video:{facingMode:{ideal:"environment"},width:{ideal:1280},height:{ideal:720}}}, videoRef.current, (result, _err, ctl) => {
          if (cancelled || stopped) { ctl.stop(); return; }
          if (!result) {
            absentSince ||= performance.now();
            if (performance.now()-absentSince >= 350) last = "";
            return;
          }
          absentSince = 0;
          const code = result.getText();
          if (busy || (continuous && last === code)) return;
          last = code;
          if (!continuous) { stopped = true; ctl.stop(); }
          busy = true;
          void Promise.resolve(handler.current(code)).finally(() => { busy = false; });
        });
        if (cancelled) controls.stop();
      } catch {
        if (!cancelled) setError("Не удалось получить доступ к камере. Проверьте разрешения браузера.");
      }
    })();

    return () => {
      cancelled = true;
      controls?.stop();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
        <video ref={videoRef} className="w-full max-w-md rounded-lg border border-white/20" muted playsInline autoPlay />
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
