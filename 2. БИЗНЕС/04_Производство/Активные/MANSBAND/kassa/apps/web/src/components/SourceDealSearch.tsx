import { isReturnSource, returnableItems } from "@kassa/shared";
import { useEffect, useRef, useState } from "react";
import { ExternalLink, Search } from "lucide-react";
import { api, apiPath, USE_MOCK } from "../api/client";
import type { Deal } from "../data/types";
import { KIND_LABEL } from "../lib/labels";
import { formatPhone, money, shortDate } from "../lib/format";
import { Button, ContactDeclinedField, Field } from "./ui";

function phoneTail(value: string): string {
  const digits = value.replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : "";
}

function samePhone(deal: Deal, tail: string): boolean {
  return phoneTail(deal.clientPhone) === tail;
}

/** Только успешная выдача товаров. */
export function localSuccessByPhone(deals: Deal[], phone: string): Deal[] {
  const tail = phoneTail(phone);
  if (!tail) return [];
  return deals.filter((deal) => isReturnSource(deal) && samePhone(deal, tail));
}

async function remoteSuccessByPhone(phone: string): Promise<Deal[]> {
  if (USE_MOCK) return [];
  const tail = phoneTail(phone);
  if (!tail) return [];
  const rows = await api.get<Deal[]>(apiPath("/deals/search", { phone: tail }));
  return rows.filter((deal) => isReturnSource(deal) && (!phoneTail(deal.clientPhone) || samePhone(deal, tail)));
}

export function SourceDealSearch({
  deals,
  source,
  unlinked,
  clientName,
  onClientName,
  contactDeclined,
  onContactDeclined,
  onPhone,
  onPick,
  onUnlinked,
  onClear,
}: {
  deals: Deal[];
  source: Deal | null;
  unlinked: boolean;
  clientName: string;
  onClientName: (name: string) => void;
  contactDeclined: boolean;
  onContactDeclined: (value: boolean) => void;
  onPhone: (phone: string) => void;
  onPick: (deal: Deal) => void;
  onUnlinked: (phone: string, name: string) => void;
  onClear: () => void;
}) {
  const [phone, setPhone] = useState(source?.clientPhone ?? "");
  const [matches, setMatches] = useState<Deal[]>([]);
  const [searched, setSearched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const sequence = useRef(0);
  const [picking, setPicking] = useState(false);
  useEffect(() => () => { sequence.current++; }, []);

  function openSourceDeal(number: number) {
    window.location.hash = `board/all/all/${number}`;
  }

  async function pick(deal: Deal) {
    const current = ++sequence.current;
    setBusy(true);
    setPicking(true);
    setError(null);
    try {
      const available = USE_MOCK
        ? { ...deal, items: returnableItems(deal, deals) }
        : await api.get<Deal>(`/deals/${deal.number}/return-items`);
      if (current !== sequence.current) return;
      if (!available.items.length) {
        setError("В этой заявке нет доступных позиций для возврата: товар уже возвращён или состав продажи не заполнен");
        return;
      }
      onPick(available);
    } catch (err) {
      if (current === sequence.current) setError(err instanceof Error ? err.message : "Не удалось проверить позиции возврата");
    } finally {
      if (current === sequence.current) { setBusy(false); setPicking(false); }
    }
  }

  async function find() {
    const current = ++sequence.current;
    const tail = phoneTail(phone);
    if (!tail) {
      setError("Введите телефон целиком");
      setSearched(true);
      setMatches([]);
      return;
    }
    setBusy(true);
    setError(null);
    setSearched(true);
    try {
      const cached = localSuccessByPhone(deals, phone);
      setMatches(cached);
      const local = USE_MOCK ? cached : (await api.getQuery<Deal[]>("/deals/search", { phone: tail, local: 1 })).filter(isReturnSource);
      if (current !== sequence.current) return;
      setMatches(local);
      const remote = await remoteSuccessByPhone(phone);
      if (current !== sequence.current) return;
      const coveredAmo = new Set(local.flatMap((deal) => (deal.amoLeadId ? [deal.amoLeadId] : [])));
      const byNumber = new Map<number, Deal>();
      for (const deal of remote) {
        if (coveredAmo.has(deal.number)) continue;
        byNumber.set(deal.number, deal);
      }
      for (const deal of local) byNumber.set(deal.number, deal);
      const found = [...byNumber.values()].sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
      setMatches(found);
      if (found.length === 1) await pick(found[0]);
    } catch (err) {
      if (current === sequence.current) setError(err instanceof Error ? err.message : "Не удалось проверить заявки");
    } finally {
      if (current === sequence.current) setBusy(false);
    }
  }

  if (source) {
    return (
      <div className="flex flex-wrap items-center gap-2 justify-between">
        <div className="text-[13px] text-white min-w-0">
          <span className="font-semibold">#{source.number}</span>
          <span className="text-mute">
            {" "}
            · {KIND_LABEL[source.kind] ?? source.kind} · {source.clientName} · {formatPhone(source.clientPhone)} ·{" "}
            {money(source.total)}
          </span>
        </div>
        <div className="flex gap-2">
          <Button variant="subtle" onClick={() => openSourceDeal(source.number)}>
            <ExternalLink size={14} /> Открыть
          </Button>
          <Button variant="subtle" onClick={onClear}>
            Другая заявка
          </Button>
        </div>
      </div>
    );
  }

  if (unlinked) {
    return (
      <div className="space-y-3">
        <div className="text-[13px] text-mute">Без привязки к исходной заявке</div>
        <div className="grid sm:grid-cols-2 gap-3">
          <Field label="Телефон клиента" required={!contactDeclined}>
            <input
              className="input"
              inputMode="tel"
              value={phone}
              placeholder="+7 (___) ___-__-__"
              onChange={(e) => {
                const next = formatPhone(e.target.value);
                setPhone(next);
                onPhone(next);
              }}
            />
          </Field>
          <Field label="Имя клиента" required={!contactDeclined}>
            <input className="input" value={clientName} onChange={(e) => onClientName(e.target.value)} />
          </Field>
        </div>
        {!phone && <div><ContactDeclinedField checked={contactDeclined} onChange={onContactDeclined} /></div>}
        <Button variant="subtle" onClick={onClear}>
          Вернуться к поиску
        </Button>
      </div>
    );
  }

  return (
    <div>
      <div className="flex gap-2 items-end">
        <div className="flex-1">
          <Field label="Телефон клиента">
            <input
              className="input"
              inputMode="tel"
              value={phone}
              placeholder="+7 (___) ___-__-__"
              onChange={(e) => {
                sequence.current++; setBusy(false); setPicking(false); setError(null);
                setPhone(formatPhone(e.target.value));
                setSearched(false);
                setMatches([]);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") void find();
              }}
            />
          </Field>
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={() => void find()}
          className="inline-flex items-center gap-1.5 rounded-lg bg-ink-700 hover:bg-ink-600 text-white font-semibold px-3 py-2.5 disabled:opacity-50"
        >
          <Search size={16} /> {busy ? "Ищем…" : "Найти"}
        </button>
      </div>
      {error && <div className="mt-3 text-[12px] text-amber-300/80">{error}</div>}
      {searched && !busy && matches.length === 0 && !error && (
        <div className="mt-3 text-[12px] text-amber-300/80">
          Успешных заявок с этим телефоном нет. Можно провести без привязки.
        </div>
      )}
      {matches.length > 0 && (
        <div className="mt-3 space-y-1.5">
          {matches.map((deal) => (
            <button
              key={deal.id || deal.number}
              type="button"
              disabled={picking}
              onClick={() => void pick(deal)}
              className="w-full text-left rounded-lg border border-ink-700 bg-ink-900 px-3 py-2 hover:border-ink-500"
            >
              <span className="text-white text-[13px] font-semibold">#{deal.number}</span>
              <span className="text-mute text-[13px]">
                {" "}
                · {KIND_LABEL[deal.kind] ?? deal.kind} · {deal.clientName} · {money(deal.total)} ·{" "}
                {shortDate(deal.createdAt)}
              </span>
            </button>
          ))}
        </div>
      )}
      <div className="mt-3">
        <Button variant="subtle" disabled={busy || (!!phone.trim() && (!searched || !!error))} onClick={() => onUnlinked(formatPhone(phone), clientName.trim())}>
          Провести без привязки к заявке
        </Button>
      </div>
    </div>
  );
}
