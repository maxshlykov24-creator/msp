import { useEffect, useMemo, useRef, useState } from "react";
import { CatalogPhoto } from "./CatalogPhoto";
import { ArrowRight, Check, Package, ScanLine, Undo2 } from "lucide-react";
import { TASK_QUEUES, taskDueLabel, taskActionLabel, taskKindLabel, type Product } from "@kassa/shared";
import { api, USE_MOCK } from "../api/client";
import { Button, StageBadge } from "./ui";
import { assigneeLabel, createdByLabel } from "./CreateTaskForm";
import { MovementCheck } from "./MovementCheck";
import { BarcodeScannerModal } from "./BarcodeScanner";
import { money, shortDate, timeOf } from "../lib/format";
import { useStore } from "../store";

export interface TaskDetailModel {
  id: string;
  kind: string;
  title: string;
  store?: string;
  assigneeRole?: string;
  dealNumber?: number;
  status: "pending" | "done" | string;
  createdAt: string;
  createdBy?: string;
  metadata?: Record<string, unknown> | null;
}

export function TaskInstruction({ task }: { task: Pick<TaskDetailModel, "kind" | "title" | "dealNumber"> }) {
  if (task.kind !== "defect_sticker" || !task.dealNumber) return <>{task.title}</>;
  const number = `№${task.dealNumber}`;
  const index = task.title.indexOf(number);
  if (index < 0) return <>{task.title}</>;
  return <>{task.title.slice(0, index)}<strong className="font-bold text-emerald-300">{number}</strong>{task.title.slice(index + number.length)}</>;
}

export interface TaskPositionLine {
  name: string;
  quantity?: number;
  productId?: string;
  barcode?: string;
  code?: string;
  article?: string;
}

function isReadableProductName(name: string | undefined | null): boolean {
  const s = (name ?? "").trim();
  if (!s) return false;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) return false;
  if (s.startsWith("name:")) return false;
  return true;
}

/** Достаём позиции из metadata (объекты с name или старые строки). */
export function positionsFromTaskMeta(
  meta?: Record<string, unknown> | null
): TaskPositionLine[] {
  const raw = meta?.positions;
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out: TaskPositionLine[] = [];
  for (let i = 0; i < raw.length; i++) {
    const row = raw[i];
    if (typeof row === "string") {
      const name = row.trim();
      if (name) out.push({ name: isReadableProductName(name) ? name : `Позиция ${i + 1}` });
      continue;
    }
    if (!row || typeof row !== "object") continue;
    const o = row as {
      name?: unknown;
      productId?: unknown;
      quantity?: unknown;
      barcode?: unknown;
      code?: unknown;
      article?: unknown;
    };
    const productId = typeof o.productId === "string" ? o.productId : undefined;
    const rawName = typeof o.name === "string" ? o.name.trim() : "";
    const name = isReadableProductName(rawName)
      ? rawName
      : `Позиция ${i + 1}`;
    const quantity = Number(o.quantity);
    out.push({
      name,
      quantity: Number.isFinite(quantity) && quantity > 0 ? quantity : undefined,
      productId,
      barcode: typeof o.barcode === "string" ? o.barcode : undefined,
      code: typeof o.code === "string" ? o.code : undefined,
      article: typeof o.article === "string" ? o.article : undefined,
    });
  }
  return out;
}

export function routeFromTaskMeta(meta?: Record<string, unknown> | null): {
  from: string;
  to: string;
} | null {
  const from = typeof meta?.from === "string" ? meta.from.trim() : "";
  const to = typeof meta?.to === "string" ? meta.to.trim() : "";
  if (!from && !to) return null;
  return { from: from || "—", to: to || "—" };
}

const ROLE_SHORT: Record<string, string> = Object.fromEntries(
  TASK_QUEUES.map((q) => [q.role, q.short])
);

function dealKindFromMeta(meta?: Record<string, unknown> | null): string | null {
  if (typeof meta?.dealKindLabel === "string" && meta.dealKindLabel.trim()) {
    return meta.dealKindLabel.trim();
  }
  if (meta?.dealKind === "deferred") return "Отложка";
  if (meta?.dealKind === "promise") return "Обещание";
  if (meta?.dealKind === "delivery") return "Доставка";
  return null;
}

/** Кто поставил / ответственный / отправил — без лишнего шума. */
function peopleLines(task: TaskDetailModel): string[] {
  const meta = task.metadata ?? {};
  const roleKey =
    (typeof meta.sentByRole === "string" && meta.sentByRole) ||
    (typeof meta.authorRole === "string" && meta.authorRole) ||
    task.assigneeRole ||
    "";
  const role = ROLE_SHORT[roleKey] ?? roleKey;
  const lines: string[] = [];

  if (task.kind === "movement_accept") {
    const sent =
      (typeof meta.sentBy === "string" && meta.sentBy.trim()) || task.createdBy?.trim() || "";
    if (sent) lines.push(`от ${role} (${sent})`);
    else if (role) lines.push(`от ${role}`);
    return lines;
  }

  if (task.kind === "movement") {
    const author = task.createdBy?.trim() || "";
    const responsible =
      typeof meta.assigneeName === "string" ? meta.assigneeName.trim() : "";
    if (author && responsible && author !== responsible) {
      lines.push(`поставил ${author}`);
      lines.push(`ответственный ${responsible}`);
    } else if (author) {
      lines.push(`поставил ${author}${role ? ` · ${role}` : ""}`);
    } else if (responsible) {
      lines.push(`ответственный ${responsible}`);
    }
    return lines;
  }
  return [];
}

function codesOf(p: TaskPositionLine): string[] {
  return [p.barcode, p.code, p.article]
    .map((v) => (v ?? "").trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Карточка задачи: маршрут откуда→куда и список позиций.
 * Перемещение / приёмка / «Сделать отложку» — обязательный скан позиций
 * перед «Товар в пути» / «Товар отложен» / «Отложил».
 */
export function TaskDetail({
  task,
  onClose,
  onComplete,
  onReopen,
  onOpenDeal,
}: {
  task: TaskDetailModel;
  onClose: () => void;
  onComplete?: () => void;
  onReopen?: () => Promise<void>;
  onOpenDeal?: (dealNumber: number) => void;
}) {
  const { deals } = useStore();
  const [reopening, setReopening] = useState(false);
  const [reopenError, setReopenError] = useState<string | null>(null);
  const meta = task.metadata ?? undefined;
  const parsedRoute = routeFromTaskMeta(meta);
  const route =
    task.kind === "assemble_cdek"
      ? {
          from: parsedRoute?.from && parsedRoute.from !== "—" ? parsedRoute.from : task.store?.trim() || "—",
          to: parsedRoute?.to && parsedRoute.to !== "—" ? parsedRoute.to : "СДЭК",
        }
      : parsedRoute;
  const basePositions = useMemo(() => {
    const list = positionsFromTaskMeta(meta);
    if (!task.dealNumber || list.length === 0) return list;
    const deal = deals.find((d) => d.number === task.dealNumber);
    if (!deal) return list;
    return list.map((p) => {
      if (isReadableProductName(p.name) && !p.name.startsWith("Позиция ")) return p;
      const item = p.productId
        ? deal.items.find((it) => it.productId === p.productId)
        : undefined;
      return item && isReadableProductName(item.name)
        ? { ...p, name: item.name, barcode: p.barcode || item.barcode }
        : p;
    });
  }, [meta, task.dealNumber, deals]);
  const [resolvedNames, setResolvedNames] = useState<Record<string, string>>({});
  const [scannedKeys, setScannedKeys] = useState<Set<string>>(() => new Set());
  const [scanError, setScanError] = useState<string | null>(null);
  const [scanOk, setScanOk] = useState<string | null>(null);
  const [scannerOpen, setScannerOpen] = useState(false);
  const [manualCode, setManualCode] = useState("");
  const scanInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (USE_MOCK) return;
    const need = basePositions.filter(
      (p) => p.productId && (!isReadableProductName(p.name) || p.name.startsWith("Позиция "))
    );
    if (need.length === 0) return;
    let cancelled = false;
    void (async () => {
      const entries: Record<string, string> = {};
      await Promise.all(
        need.map(async (p) => {
          try {
            const data = await api.get<{ name?: string }>(
              `/catalog/${encodeURIComponent(p.productId!)}/stock?cache=1`
            );
            if (data?.name && isReadableProductName(data.name)) {
              entries[p.productId!] = data.name;
            }
          } catch {
            // каталог недоступен — оставим «Позиция N»
          }
        })
      );
      if (!cancelled && Object.keys(entries).length) {
        setResolvedNames((prev) => ({ ...prev, ...entries }));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [basePositions, task.id]);

  const positions = useMemo(
    () =>
      basePositions.map((p) =>
        p.productId && resolvedNames[p.productId]
          ? { ...p, name: resolvedNames[p.productId]! }
          : p
      ),
    [basePositions, resolvedNames]
  );

  const needsSetup = task.kind === "movement" && meta?.needsSetup === true;
  const isMove = task.kind === "movement" || task.kind === "movement_accept";
  const isReserve = task.kind === "reserve";
  const isReserveOps =
    isReserve || task.kind === "reserve_call" || task.kind === "unreserve";
  const isAssemble = task.kind === "assemble_cdek";
  const isTakeToCdek = task.kind === "take_to_cdek";
  const isPickupFromCdek = task.kind === "pickup_from_cdek";
  const isSary = task.kind === "sary_send";
  const isPromise = task.kind === "promise_follow";
  const promiseText =
    (typeof meta?.comment === "string" && meta.comment.trim()) || task.title.trim();
  /** Позиции списком: сборка / отнести / забрать. Скан обязателен на сборке и на «Сделать отложку». */
  const showDeliveryPositions = isAssemble || isTakeToCdek || isPickupFromCdek;
  const showScanPositions = isMove || showDeliveryPositions || isReserve;
  const saryPhone = typeof meta?.phone === "string" ? meta.phone.trim() : "";
  const saryFriend =
    typeof meta?.client === "string" && meta.client.trim() ? meta.client.trim() : "";
  const saryAmount =
    typeof meta?.amount === "number" && meta.amount > 0 ? meta.amount : 1000;
  const who = assigneeLabel(task);
  const creator = createdByLabel(task);
  const dealKind = dealKindFromMeta(meta);
  const people = peopleLines(task);
  const requiresScan =
    (isMove || isAssemble || isReserve) &&
    task.status === "pending" &&
    !needsSetup &&
    positions.length > 0;
  const clientName =
    typeof meta?.client === "string" && meta.client.trim() ? meta.client.trim() : "";
  const untilRaw = typeof meta?.reservedUntil === "string" ? meta.reservedUntil : "";
  const untilLabel = (() => {
    const m = untilRaw.trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
    return m ? `${m[3]}.${m[2]}.${m[1]}` : untilRaw.trim() || null;
  })();
  const dealStage =
    (typeof meta?.dealStage === "string" && meta.dealStage.trim()
      ? meta.dealStage.trim()
      : "") ||
    (task.dealNumber != null ? deals.find((d) => d.number === task.dealNumber)?.stage ?? "" : "");

  const positionKey = (p: TaskPositionLine, i: number) =>
    p.productId ? `id:${p.productId}` : `name:${p.name}:${i}`;

  const allScanned =
    !requiresScan ||
    positions.every((p, i) => scannedKeys.has(positionKey(p, i)));

  async function applyScan(raw: string) {
    const code = raw.trim();
    if (!code) return;
    setScanError(null);
    setScanOk(null);
    const normalized = code.toLowerCase();

    let matchIndex = positions.findIndex((p) => codesOf(p).includes(normalized));

    if (matchIndex < 0 && !USE_MOCK) {
      try {
        const hits = await api.getQuery<Product[]>("/catalog/search", {
          q: code,
          limit: 8,
        });
        const ids = new Set(hits.map((h) => h.id));
        matchIndex = positions.findIndex((p) => p.productId && ids.has(p.productId));
      } catch {
        // поиск недоступен — остаёмся на локальных кодах
      }
    }

    if (matchIndex < 0) {
      setScanError(`Штрихкод «${code}» не из этой задачи`);
      return;
    }
    const key = positionKey(positions[matchIndex]!, matchIndex);
    if (scannedKeys.has(key)) {
      setScanOk(`Уже отсканировано: ${positions[matchIndex]!.name}`);
      return;
    }
    setScannedKeys((prev) => new Set(prev).add(key));
    setScanOk(`Сошлось: ${positions[matchIndex]!.name}`);
    setManualCode("");
  }

  useEffect(() => {
    if (!requiresScan) return;
    const t = window.setTimeout(() => scanInputRef.current?.focus(), 120);
    return () => window.clearTimeout(t);
  }, [requiresScan, task.id]);

  if (!USE_MOCK && isMove && task.status === "pending" && !needsSetup) return <MovementCheck key={task.id} initial={task} onClose={onClose}/>;
  return (
    <div className="space-y-5">
      {scannerOpen && (
        <BarcodeScannerModal
          onDetected={(code) => {
            setScannerOpen(false);
            void applyScan(code);
          }}
          onClose={() => setScannerOpen(false)}
        />
      )}

      <div>
        <div className="flex flex-wrap items-center gap-2 mb-2">
          <h2 className="text-xl font-bold text-white leading-snug">{taskKindLabel(task.kind)}</h2>
          {dealStage && <StageBadge stage={dealStage} />}
          {task.status === "done" && (
            <span className="text-[12px] text-mute">выполнено</span>
          )}
        </div>
        <div className="text-[13px] text-mute flex flex-wrap gap-x-3 gap-y-0.5">
          {clientName && <span className="text-mute-soft">{clientName}</span>}
          {isSary && (saryFriend || saryPhone) && (
            <span>{[saryFriend, saryPhone].filter(Boolean).join(" · ")}</span>
          )}
          {isSary && <span>{money(saryAmount)}</span>}
          {isReserveOps && untilLabel && (
            <span>{task.kind === "reserve" ? `до ${untilLabel}` : `срок ${untilLabel}`}</span>
          )}
          {dealKind && !isMove && <span>{dealKind}</span>}
          {task.store && !isMove && <span>{task.store}</span>}
          {who && <span>{who}</span>}
          <span>
            {shortDate(task.createdAt)} {timeOf(task.createdAt)}
          </span>
          {typeof task.metadata?.dueDate === "string" && task.metadata.dueDate && (
            <span>срок {taskDueLabel(task)}</span>
          )}
          {people.map((line) => (
            <span key={line}>{line}</span>
          ))}
          {creator && !people.length && <span>поставил {creator}</span>}
        </div>
      </div>

      {task.kind === "defect_sticker" && <p className="text-white"><TaskInstruction task={task} /></p>}

      {task.kind === "manual_check" && meta?.source === "cdek_partial_return" && (
        <div className="space-y-2 text-sm text-white">
          <p>{task.title}</p>
          {Number.isSafeInteger(meta.amoLeadId) && (
            <a className="text-gold underline" href={"https://mansband.amocrm.ru/leads/detail/" + meta.amoLeadId}
               target="_blank" rel="noopener noreferrer">Открыть сделку в amoCRM</a>
          )}
          <p className="text-mute">Отметь задачу выполненной после приёмки перечисленных позиций.</p>
        </div>
      )}

      {isPromise && promiseText && (
        <div className="rounded-xl border border-ink-700 bg-ink-900/50 px-4 py-3 text-[15px] text-white leading-snug whitespace-pre-wrap">
          {promiseText}
        </div>
      )}

      {(isMove || isAssemble) && route && (
        <div className="rounded-xl border border-ink-700 bg-ink-900/50 p-4">
          <div className="grid grid-cols-[1fr_auto_1fr] gap-3 items-stretch">
            <div className="min-w-0 rounded-lg bg-ink-800/80 px-3 py-3">
              <div className="text-[11px] uppercase tracking-wide text-mute mb-1">Откуда</div>
              <div className="text-[15px] font-semibold text-white break-words leading-snug">
                {route.from}
              </div>
            </div>
            <div className="flex items-center justify-center text-gold shrink-0 px-0.5">
              <ArrowRight size={22} strokeWidth={2.25} />
            </div>
            <div className="min-w-0 rounded-lg bg-ink-800/80 px-3 py-3">
              <div className="text-[11px] uppercase tracking-wide text-mute mb-1">Куда</div>
              <div className="text-[15px] font-semibold text-white break-words leading-snug">
                {route.to}
              </div>
            </div>
          </div>
        </div>
      )}

      {showScanPositions && (
        <div>
          <div className="flex items-center gap-2 mb-2">
            <Package size={15} className="text-gold" />
            <div className="text-[13px] font-semibold text-white">
              Позиции
              {positions.length > 0 ? ` · ${positions.length}` : ""}
              {requiresScan && (
                <span className="text-mute font-normal">
                  {" "}
                  · отсканировано {scannedKeys.size}/{positions.length}
                </span>
              )}
            </div>
          </div>
          {needsSetup && positions.length === 0 ? (
            <div className="rounded-lg border border-amber-400/35 bg-amber-400/10 px-3 py-3 text-[13px] text-amber-100/95">
              Позиции ещё не выбраны. Откройте заявку и оформите перемещение: откуда, куда и что
              везём.
            </div>
          ) : positions.length === 0 ? (
            <div className="rounded-lg border border-ink-700 px-3 py-3 text-[13px] text-mute">
              Список позиций не сохранён в задаче. Откройте заявку — там полный состав.
            </div>
          ) : (
            <ul className="rounded-lg border border-ink-700 divide-y divide-ink-700 overflow-hidden">
              {positions.map((p, i) => {
                const key = positionKey(p, i);
                const ok = scannedKeys.has(key);
                return (
                  <li
                    key={`${p.productId ?? p.name}-${i}`}
                    className={`flex items-start gap-3 px-3 py-2.5 ${
                      ok ? "bg-emerald-500/10" : "bg-ink-900/40"
                    }`}
                  >
                    <span className="text-mute text-[12px] tabular-nums w-5 shrink-0 pt-0.5">
                      {i + 1}.
                    </span>
                    <CatalogPhoto name={p.name} />
                    <span className="flex-1 min-w-0 text-[14px] text-white break-words">
                      {p.name}
                      {requiresScan && (
                        <span className={`block text-[12px] mt-0.5 ${ok ? "text-emerald-300" : "text-mute"}`}>
                          {ok ? "Отсканировано" : "Нужен скан"}
                        </span>
                      )}
                    </span>
                    {p.quantity != null && (
                      <span className="shrink-0 text-[13px] font-semibold text-gold-soft tabular-nums">
                        × {p.quantity}
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          )}

          {requiresScan && (
            <div className="mt-3 space-y-2">
              <div className="field-label">Сканирование для перепроверки</div>
              <div className="flex flex-wrap gap-2">
                <input
                  ref={scanInputRef}
                  className="input flex-1 min-w-[12rem]"
                  value={manualCode}
                  onChange={(e) => setManualCode(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void applyScan(manualCode);
                    }
                  }}
                  placeholder="Штрихкод или артикул…"
                  autoComplete="off"
                  inputMode="none"
                />
                <Button variant="subtle" onClick={() => setScannerOpen(true)}>
                  <ScanLine size={15} /> Камера
                </Button>
                <Button
                  variant="subtle"
                  disabled={!manualCode.trim()}
                  onClick={() => void applyScan(manualCode)}
                >
                  Проверить
                </Button>
              </div>
              {scanError && <div className="text-[12px] text-amber-300/90">{scanError}</div>}
              {scanOk && <div className="text-[12px] text-emerald-300/90">{scanOk}</div>}
              {!allScanned && (
                <div className="hint-only text-[12px] text-mute">
                  Отсканируйте все позиции — только после этого станет доступна кнопка «
                  {taskActionLabel(task.kind)}».
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {!showScanPositions && positions.length > 0 && (
        <ul className="rounded-lg border border-ink-700 divide-y divide-ink-700 overflow-hidden">
          {positions.map((p, i) => (
            <li key={i} className="flex items-center gap-3 px-3 py-2.5 text-[14px] text-white bg-ink-900/40">
              <CatalogPhoto name={p.name} />
              <span>{p.name}{p.quantity != null ? ` × ${p.quantity}` : ""}</span>
            </li>
          ))}
        </ul>
      )}

      {reopenError && <div className="text-[13px] text-amber-300/90">{reopenError}</div>}
      <div className="flex flex-wrap items-center justify-end gap-2 pt-1 border-t border-ink-700">
        <Button variant="subtle" onClick={onClose}>
          Закрыть
        </Button>
        {task.status === "done" && onReopen && (
          <Button
            variant="subtle"
            disabled={reopening}
            onClick={() => {
              setReopening(true);
              setReopenError(null);
              void onReopen()
                .then(() => onClose())
                .catch((err: unknown) => {
                  setReopenError(err instanceof Error ? err.message : "Не удалось отменить выполнение");
                })
                .finally(() => setReopening(false));
            }}
          >
            <Undo2 size={15} /> {reopening ? "Отмена…" : "Отменить выполнение"}
          </Button>
        )}
        {task.dealNumber != null && onOpenDeal && (
          <Button variant="subtle" onClick={() => onOpenDeal(task.dealNumber!)}>
            Открыть заявку
          </Button>
        )}
        {task.status === "pending" && !needsSetup && onComplete && (
          <Button
            disabled={requiresScan && !allScanned}
            onClick={() => {
              if (requiresScan && !allScanned) return;
              onComplete();
              onClose();
            }}
          >
            <Check size={15} /> {taskActionLabel(task.kind)}
          </Button>
        )}
      </div>
    </div>
  );
}
