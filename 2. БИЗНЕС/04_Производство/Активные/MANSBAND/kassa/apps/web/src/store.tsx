import { useDayStore } from "./components/DayStore";
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { dealEditVersion, mansbandPayoutAmount } from "@kassa/shared";
import type { Certificate, Deal, QueueItem, SaryPayout, Store } from "./data/types";
import { CERTIFICATES, DEALS, QUEUE, SARY } from "./data/mock";
import { api, ApiError, USE_MOCK } from "./api/client";
import { useAuth } from "./auth/AuthContext";
import { connectWs } from "./api/ws";
import type { PhotoUploadItem } from "./lib/photo";

interface StoreState {
  deals: Deal[];
  dealsLoading: boolean;
  certificates: Certificate[];
  queue: QueueItem[];
  sary: SaryPayout[];
  activeStore: Store;
  activeConsultant: string;
  setActiveConsultant: (c: string) => void;
  addDeal: (d: Deal, photos?: PhotoUploadItem[], opts?: { strict?: boolean }) => Promise<Deal>;
  updateDealStage: (id: string, stage: string, reason?: string) => void;
  /** Полное обновление заявки (карточка как форма). */
  updateDeal: (id: string, patch: Partial<Deal> & { reason?: string }, expectedItems?: Deal["items"], baseline?: Deal) => Promise<Deal | null>;
  /** Положить в список заявку, которую уже вернул сервер. */
  replaceDeal: (deal: Deal) => void;
  addDealComment: (id: string, text: string, who: string) => void;
  /** Продажа компании: консультант отмечает выдачу товара и передачу документов. */
  handoverCompany: (id: string, patch: { issued?: boolean; documentsHanded?: boolean }) => void;
  addQueueItem: (q: QueueItem) => void;
  /** `amount` не задан — закрыть остаток целиком; задан — частичная выдача. */
  issueQueueItem: (id: string, methodId: string, amount?: number) => Promise<void>;
  /** Вернуть закрытую позицию Эдвина/Миши обратно в работу. */
  reopenQueueItem: (id: string) => Promise<void>;
  /** Новая выплата тому, кто направил клиента. */
  addSary: (input: {
    client: string;
    phone: string;
    amount: number;
    reason: string;
    refDealNumber?: number;
  }) => void;
  markSarySent: (id: string) => void;
  /** Пачка за день: одна отметка, один скриншот и один способ перевода на группу. */
  markSaryBatchSent: (
    ids: string[],
    screenshot: { filename: string; contentBase64: string },
    methodId: string
  ) => Promise<void>;
  redeemCertificate: (number: string, amount: number, expectedBalance: number) => Promise<Certificate>;
  nextNumber: () => number;
  findByPhone: (phone: string) => Deal | undefined;
  findSlivByPhone: (phone: string) => Deal | undefined;
}

const dirtyForms = new Set<symbol>();
export function clearFormGuards() { dirtyForms.clear(); }
export function confirmFormLeave() {
  if (!dirtyForms.size) return true;
  if (!window.confirm("Выйти и потерять несохранённые изменения?")) return false;
  clearFormGuards();
  return true;
}
export function useFormGuard(dirty: boolean) {
  const id = useRef(Symbol());
  useEffect(() => {
    const key = id.current;
    if (!dirty) return;
    dirtyForms.add(key);
    const leave = (e: BeforeUnloadEvent) => {
      if (dirtyForms.has(key)) { e.preventDefault(); e.returnValue = ""; }
    };
    window.addEventListener("beforeunload", leave);
    return () => { dirtyForms.delete(key); window.removeEventListener("beforeunload", leave); };
  }, [dirty]);
}

const Ctx = createContext<StoreState | null>(null);

/** Консультант на форме (#new) — не трогаем фоновые списки, чтобы ничего не «слетело». */
function isDealFormOpen(): boolean {
  try {
    return window.location.hash.replace(/^#/, "").startsWith("new");
  } catch {
    return false;
  }
}

export function StoreProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const [restoredNumber,setRestoredNumber] = useState<number>();
  const shownReceipt = useRef(restoredNumber);
  shownReceipt.current = restoredNumber;
  const pendingPrefix = user ? "kassa:checkout:"+user.id+":" : "";
  useEffect(()=>{
    if (!pendingPrefix || USE_MOCK) return;
    let active=true;
    async function recover() {
      for (const slot of Object.keys(sessionStorage).filter(key=>key.startsWith(pendingPrefix))) {
        const key=sessionStorage.getItem(slot);
        if (!key) continue;
        try {
          const saved=await api.get<Deal>("/deals/saved/"+encodeURIComponent(key));
          if (!active || sessionStorage.getItem(slot)!==key) continue;
          setDeals(prev=>[saved,...prev.filter(row=>row.number!==saved.number && row.id!==saved.id)]);
          setRestoredNumber(saved.number);
          sessionStorage.removeItem(slot);
        } catch { /* Обрыв мог произойти до записи. Следующая попытка сохранит тот же ключ. */ }
      }
    }
    void recover();
    window.addEventListener("online",recover);
    return ()=>{active=false;window.removeEventListener("online",recover);};
  },[pendingPrefix]);
  const isLogist = user?.role === "logist";
  const [deals, setDeals] = useState<Deal[]>(USE_MOCK ? DEALS : []);
  const currentDeals = useRef(deals);
  currentDeals.current = deals;
  const [dealsLoading, setDealsLoading] = useState(!USE_MOCK);
  const [certificates, setCertificates] = useState<Certificate[]>(USE_MOCK ? CERTIFICATES : []);
  const [queue, setQueue] = useState<QueueItem[]>(USE_MOCK ? QUEUE : []);
  const [sary, setSary] = useState<SaryPayout[]>(USE_MOCK ? SARY : []);
  const { store: activeStore, day: checkoutDay } = useDayStore();
  const [activeConsultant, setActiveConsultant] = useState<string>("Матвей");

  // Загрузка реальных данных + подписка на WebSocket (только не в мок-режиме).
  // Полный список заявок берём на входе и когда доезжает снимок закрытых.
  // Событие по одной заявке дописывает только её. Минутного опроса нет.
  // Пока консультант на #new — не трогаем deals/certs/queue и глушим WS.
  useEffect(() => {
    if (USE_MOCK) return;
    let wsDelayTimer: ReturnType<typeof setTimeout> | null = null;
    let disconnectWs: (() => void) | null = null;
    let live = true;
    const route = () => window.location.hash.slice(1).split("/")[0] || "board";
    const dealFetchGen = new Map<number, number>();
    const reloadRelated = () => {
      const current = route();
      if (!["queue", "misha", "tasks"].includes(current)) return;
      const before = new Map(currentDeals.current.map(row => [row.number, row]));
      api.get<Deal[]>("/deals").then(rows => { if (live && route() === current) setDeals(prev => {
        const changed = new Map(prev.filter(d => before.get(d.number) !== d).map(d => [d.number,d]));
        const seen = new Set(rows.map(row => row.number));
        return [...prev.filter(row => !seen.has(row.number)), ...rows.map(row => changed.get(row.number) ?? row)];
      }); }).catch(() => {});
    };
    const upsertDeal = (deal: Deal) => {
      setDeals((prev) => {
        const i = prev.findIndex((d) => d.number === deal.number);
        if (i === -1) return [deal, ...prev];
        const next = prev.slice();
        next[i] = deal;
        return next;
      });
    };
    const reloadOneDeal = (number: number) => {
      if (isDealFormOpen()) return;
      const previous = currentDeals.current.find(d => d.number === number);
      const gen = (dealFetchGen.get(number) ?? 0) + 1;
      dealFetchGen.set(number, gen);
      api
        .get<Deal>(`/deals/${number}`)
        .then((deal) => {
          if (!live || dealFetchGen.get(number) !== gen) return;
          if (currentDeals.current.find(d => d.number === number) === previous) upsertDeal(deal);
        })
        .catch(() => {});
    };
    const reloadCerts = () => {
      if (isLogist || route() !== "certificates") return;
      api.get<Certificate[]>("/certificates").then(rows => { if (live) setCertificates(rows); }).catch(() => {});
    };
    const reloadQueue = () => {
      if (isLogist || route() === "new") return;
      api.get<QueueItem[]>("/queue").then(rows => { if (live) setQueue(rows); }).catch(() => {});
    };
    const reloadSary = () => {
      if (isLogist || route() !== "tasks") return;
      api.get<SaryPayout[]>("/sary").then(rows => { if (live) setSary(rows); }).catch(() => {});
    };
    const refreshRoute = () => {
      reloadRelated();
      reloadQueue();
      reloadCerts();
      reloadSary();
    };
    let lastRoute = route();

    const stopWs = () => {
      if (wsDelayTimer) {
        clearTimeout(wsDelayTimer);
        wsDelayTimer = null;
      }
      disconnectWs?.();
      disconnectWs = null;
    };

    const startWs = () => {
      if (disconnectWs || wsDelayTimer || isDealFormOpen()) return;
      // Задержка: на iOS лимит параллельных соединений; сначала отдаём HTTP
      wsDelayTimer = setTimeout(() => {
        wsDelayTimer = null;
        if (isDealFormOpen() || disconnectWs) return;
        disconnectWs = connectWs((ev) => {
          if (isDealFormOpen()) return;
          const payload = (ev.payload ?? {}) as { number?: number; source?: string };
          switch (ev.type) {
            case "deal.created":
            case "deal.updated":
            case "deal.stage_changed":
              window.dispatchEvent(new Event("kassa:board"));
              if (typeof payload.number === "number" && (route() !== "board" || payload.number === shownReceipt.current || window.location.hash.endsWith("/" + payload.number))) reloadOneDeal(payload.number);
              break;

            case "certificate.updated":
              reloadCerts();
              break;
            case "queue.updated":
              reloadQueue();
              break;
            case "sary.updated":
              reloadSary();
              break;
            default:
              break;
          }
        }, () => {
          refreshRoute();
          window.dispatchEvent(new Event("kassa:tasks"));
        });
      }, 2000);
    };

    refreshRoute();
    setDealsLoading(false);
    if (!isDealFormOpen()) startWs();
    const onHash = () => {
      const next = route();
      if (next === lastRoute) return;
      lastRoute = next;
      if (next === "new") stopWs();
      else { refreshRoute(); startWs(); }
    };
    window.addEventListener("hashchange", onHash);

    return () => {
      live = false;
      stopWs();
      window.removeEventListener("hashchange", onHash);
    };
  }, [isLogist]);

  const value = useMemo<StoreState>(
    () => ({
      deals,
      dealsLoading,
      certificates,
      queue,
      sary,
      activeStore,
      activeConsultant,
      setActiveConsultant,
      addDeal: async (d, photos) => {
        if (USE_MOCK) setDeals((prev) => [d, ...prev]);
        // Сдача → очередь Эдвина только при «Получить от Mansband», не при «Выдано клиенту».
        if (USE_MOCK && d.changeStatus === "pending") {
          const changeAmt = Math.max(0, (d.paid ?? 0) - (d.total ?? 0) - (d.tips ?? 0));
          if (changeAmt > 0) {
            const q: QueueItem = {
              id: crypto.randomUUID(),
              kind: "change",
              dealNumber: d.number,
              client: d.clientName,
              amount: changeAmt,
              destination: d.changeDestination || "",
              status: "pending",
              issuedAmount: 0,
              payouts: [],
              createdAt: d.createdAt,
            };
            setQueue((prev) => [q, ...prev]);
          }
        }
        if (USE_MOCK && d.tips && d.tips > 0 && d.tipsDestination) {
          const tipsItem = {
            id: crypto.randomUUID(),
            kind: "tips",
            dealNumber: d.number,
            client: d.consultant,
            amount: d.tips,
            destination: d.tipsDestination,
            status: "pending",
            createdAt: d.createdAt,
          } as unknown as QueueItem;
          setQueue((prev) => [tipsItem, ...prev]);
        }
        if (USE_MOCK && d.returnStatus === "pending") {
          const via = d.returnPayouts?.length
            ? mansbandPayoutAmount(d.returnPayouts)
            : Math.abs(d.total ?? 0);
          if (via > 0) {
            setQueue((prev) => [
              {
                id: crypto.randomUUID(),
                kind: "refund",
                dealNumber: d.number,
                client: d.clientName,
                amount: via,
                destination: d.returnDestination || "",
                status: "pending",
                issuedAmount: 0,
                payouts: [],
                createdAt: d.createdAt,
              },
              ...prev,
            ]);
          }
        }
        if (USE_MOCK) return d;
        const {id,number:_number,createdAt:_createdAt,idempotencyKey:_prior,...fields}=d;
        const fingerprint = await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify([fields,photos??[]])));
        const slot = pendingPrefix+Array.from(new Uint8Array(fingerprint), byte=>byte.toString(16).padStart(2,"0")).join("");
        const key = sessionStorage.getItem(slot) ?? id;
        sessionStorage.setItem(slot,key);
        try {
          const saved = await api.post<Deal>("/deals?background=1", {...d,id:key,idempotencyKey:key,photos,checkoutDay});
          sessionStorage.removeItem(slot);
          setDeals(prev => [saved, ...prev.filter(row => row.number !== saved.number && row.id !== saved.id)]);
          setRestoredNumber(saved.number);
          // После продажи/оплаты сертификатом — обновить реестр балансов
          const touchedCert =
            d.kind === "cert_plastic" ||
            d.kind === "cert_digital" ||
            d.payments.some((p) => !!p.certificateNumber);
          if (touchedCert) {
            api.get<Certificate[]>("/certificates").then(setCertificates).catch(() => {});
          }

          return saved;
        } catch (err) {
          if (!(err instanceof ApiError) || err.status>=500 || [0,408,409].includes(err.status)) {
            const saved=await api.get<Deal>("/deals/saved/"+encodeURIComponent(key)).catch(()=>null);
            if(saved) {
              setDeals(prev=>[saved,...prev.filter(row=>row.id!==d.id && row.number!==saved.number)]);
              sessionStorage.removeItem(slot);
              return saved;
            }
          } else sessionStorage.removeItem(slot);
          // Неподтверждённый локальный номер не показываем как принятый.
          setDeals((prev) => prev.filter((x) => x.id !== d.id));

          throw err;
        }
      },
      updateDealStage: (id, stage, reason) => {
        setDeals((prev) =>
          prev.map((d) =>
            d.id === id
              ? {
                  ...d,
                  stage,
                  history: [
                    ...(d.history ?? []),
                    {
                      at: new Date().toISOString(),
                      who: activeConsultant,
                      action: `Этап изменён: ${d.stage} → ${stage}${reason ? ` · Причина: ${reason}` : ""}`,
                    },
                  ],
                }
              : d
          )
        );
        if (!USE_MOCK) api.patch(`/deals/${id}/stage`, { stage, reason }).catch(() => {});
      },
      updateDeal: async (id, patch, expectedItems, baseline) => {
        const current = deals.find((d) => d.id === id) ?? baseline;
        if (!current) return null;
        const { reason, ...rest } = patch;
        const next: Deal = {
          ...current,
          ...rest,
          history: [
            ...(current.history ?? []),
            {
              at: new Date().toISOString(),
              who: activeConsultant,
              action:
                rest.stage && rest.stage !== current.stage
                  ? `Этап изменён: ${current.stage} → ${rest.stage}${reason ? ` · Причина: ${reason}` : ""}`
                  : `Заявка обновлена${reason ? ` · ${reason}` : ""}`,
            },
          ],
        };
        if (USE_MOCK) { setDeals(prev => prev.map(d => d.id === id ? next : d)); return next; }
        try {
          const saved = await api.patch<Deal>(`/deals/${current.number}`, { ...rest, reason, expectedItems, expectedVersion: dealEditVersion(baseline ?? current) });
          setDeals((prev) => prev.map((d) => (d.id === id ? saved : d)));
          return saved;
        } catch (error) {
          // Отказ сервера не должен оставлять в доске несохранённую оптимистичную правку.
          window.dispatchEvent(new Event("kassa:board"));
          throw error;
        }
      },
      replaceDeal: (deal) => {
        setDeals((prev) => {
          const exists = prev.some((d) => d.id === deal.id || d.number === deal.number);
          return exists
            ? prev.map((d) => (d.id === deal.id || d.number === deal.number ? deal : d))
            : [deal, ...prev];
        });
      },
      handoverCompany: (id, patch) => {
        const parts = [
          patch.issued ? "товар выдан" : null,
          patch.documentsHanded ? "документы переданы" : null,
        ].filter(Boolean);
        setDeals((prev) =>
          prev.map((d) =>
            d.id === id
              ? {
                  ...d,
                  issued: patch.issued ?? d.issued,
                  documentsStatus: patch.documentsHanded ? "handed" : d.documentsStatus,
                  history: [
                    ...(d.history ?? []),
                    {
                      at: new Date().toISOString(),
                      who: activeConsultant,
                      action: `Выдача клиенту — ${parts.join(", ")}`,
                    },
                  ],
                }
              : d
          )
        );
        if (!USE_MOCK) api.patch(`/deals/${id}/handover`, patch).catch(() => {});
      },
      addDealComment: (id, text, who) => {
        setDeals((prev) =>
          prev.map((d) =>
            d.id === id
              ? {
                  ...d,
                  history: [
                    ...(d.history ?? []),
                    { at: new Date().toISOString(), who, action: `Комментарий: ${text}` },
                  ],
                }
              : d
          )
        );
        if (!USE_MOCK) api.post(`/deals/${id}/comments`, { text }).catch(() => {});
      },
      addQueueItem: (q) => {
        setQueue((prev) => [q, ...prev]);
        if (!USE_MOCK) api.post("/queue", q).catch(() => {});
      },
      issueQueueItem: async (id, methodId, amount) => {
        if (!USE_MOCK) {
          const current = queue.find(q => q.id === id);
          if (!current) throw new Error("Задача не найдена");
          const updated = await api.patch<QueueItem>(`/queue/${id}/issue`, { methodId, amount, expectedIssuedAmount: current.issuedAmount ?? 0 });
          setQueue(prev => prev.map(q => q.id === id ? updated : q));
          return;
        }
        setQueue((prev) =>
          prev.map((q) => {
            if (q.id !== id) return q;
            const already = q.issuedAmount ?? 0;
            const part = Math.min(amount ?? q.amount - already, q.amount - already);
            const issuedAmount = already + Math.max(0, part);
            const closed = issuedAmount >= q.amount;
            return {
              ...q,
              issuedAmount,
              payouts: [
                ...(q.payouts ?? []),
                {
                  id: crypto.randomUUID(),
                  amount: Math.max(0, part),
                  methodId,
                  issuedBy: activeConsultant,
                  issuedAt: new Date().toISOString(),
                },
              ],
              status: closed ? "issued" : "pending",
              issuedAt: closed ? new Date().toISOString() : undefined,
              issuedBy: activeConsultant,
              issueMethod: methodId,
              issueAccount: methodId,
            };
          })
        );

      },
      reopenQueueItem: async (id) => {
        setQueue((prev) =>
          prev.map((q) =>
            q.id === id
              ? {
                  ...q,
                  status: "pending",
                  issuedAmount: 0,
                  payouts: [],
                  issuedAt: undefined,
                  issuedBy: undefined,
                  issueMethod: undefined,
                  issueAccount: undefined,
                }
              : q
          )
        );
        if (!USE_MOCK) {
          try {
            await api.patch(`/queue/${id}/reopen`, {});
          } catch {
            api.get<QueueItem[]>("/queue").then(setQueue).catch(() => {});
            throw new Error("Не удалось вернуть задачу в работу");
          }
        }
      },
      addSary: (input) => {
        const optimistic: SaryPayout = {
          id: crypto.randomUUID(),
          client: input.client,
          phone: input.phone,
          amount: input.amount,
          reason: input.reason,
          refDealNumber: input.refDealNumber,
          // Ручная выплата: заявки может не быть, номер проверяет сам колл-менеджер.
          seq: 1,
          phoneFound: true,
          status: "pending",
          screenshotAttached: false,
          createdAt: new Date().toISOString(),
        };
        setSary((prev) => [optimistic, ...prev]);
        if (!USE_MOCK) {
          api
            .post<SaryPayout>("/sary", input)
            .then((saved) => setSary((prev) => prev.map((s) => (s.id === optimistic.id ? saved : s))))
            .catch(() => setSary((prev) => prev.filter((s) => s.id !== optimistic.id)));
        }
      },
      markSarySent: () => {
        // Одиночная отметка без скрина запрещена — только пачка в разделе «Сары».
      },
      markSaryBatchSent: async (ids, screenshot, methodId) => {
        if (!screenshot?.contentBase64) {
          throw new Error("Приложите скриншот перевода");
        }
        if (!methodId) {
          throw new Error("Выберите, с какого счёта переведена пачка");
        }
        const set = new Set(ids);
        const sentAt = new Date().toISOString();
        let snapshot: SaryPayout[] = [];
        setSary((list) => {
          snapshot = list;
          return list.map((s) =>
            set.has(s.id) ? { ...s, status: "sent", screenshotAttached: true, sentAt } : s
          );
        });
        if (USE_MOCK) return;
        try {
          await api.patch("/sary/sent", { ids, screenshot, methodId });
        } catch (err) {
          setSary(snapshot);
          throw err;
        }
      },
      redeemCertificate: async (number, amount, expectedBalance) => {
        if (!USE_MOCK) {
          const updated = await api.post<Certificate>("/certificates/redeem", { number, amount, expectedBalance });
          setCertificates(prev => prev.map(c => c.number === number ? updated : c));
          return updated;
        }
        const cert = certificates.find(c => c.number === number);
        if (!cert || cert.balance !== expectedBalance) throw new Error("Баланс сертификата изменился");
        const balance = Math.round((cert.balance - amount) * 100) / 100;
        const updated: Certificate = { ...cert, balance, status: balance === 0 ? "used" : cert.status };
        setCertificates(prev => prev.map(c => c.number === number ? updated : c));
        return updated;
      },
      nextNumber: () => {
        let max = 1072;
        for (const d of deals) if (d.number > max) max = d.number;
        return max + 1;
      },
      findByPhone: (phone) => {
        const digits = phone.replace(/\D/g, "");
        if (digits.length < 10) return undefined;
        const tail = digits.slice(-10);
        return deals.find((d) => d.clientPhone.replace(/\D/g, "").includes(tail));
      },
      findSlivByPhone: (phone) => {
        const digits = phone.replace(/\D/g, "");
        if (digits.length < 10) return undefined;
        const tail = digits.slice(-10);
        return deals.find(
          (d) =>
            d.kind === "sliv" &&
            d.clientPhone.replace(/\D/g, "").slice(-10) === tail
        );
      },
    }),
    [deals, dealsLoading, certificates, queue, sary, activeStore, activeConsultant, pendingPrefix, checkoutDay]
  );

  const receipt = restoredNumber && deals.find(d => d.number === restoredNumber);
  return <Ctx.Provider value={value}>
    {restoredNumber && <div role="status" className="p-3 text-center">
      <a className="underline" href={"#board/all/all/" + restoredNumber}>Заявка №{restoredNumber}</a>
      {" сохранена. "}{receipt && (receipt.syncStatus === "pending" ? "Идёт проведение. " : receipt.syncStatus === "failed" ? "Требуется сверка. " : receipt.syncStatus === "synced" ? "Проведение завершено. " : "")}
      <button onClick={() => setRestoredNumber(undefined)}>Закрыть</button>
    </div>}
    {children}
  </Ctx.Provider>;
}

export function useStore(): StoreState {
  const v = useContext(Ctx);
  if (!v) throw new Error("useStore must be used within StoreProvider");
  return v;
}
