import { useState, useMemo, useEffect, useRef, useLayoutEffect, type MutableRefObject } from "react";
import "./panel.css";
import { useAuth } from "../auth/AuthContext";
import { api } from "../api/client";
import { seed, shift, type Product, type Snapshot, type State } from "./model";
import {
  Context,
  DialogContext,
  SaleDetail,
  payAccounts,
  now,
  type Period,
  type View,
  type Action,
} from "./common";
import { Queue, Companies, CompanyDialog } from "./companies";
import { Finance, FinanceDialog } from "./finance";

export type WorkspacePage = "queue" | "companies" | "finance";
export type WorkspaceDraft = { userId: string; snapshotDate: string; state: State };
export type WorkspaceCatalog = { userId: string; revision: string; products: Product[] };
type Props = {
  page: WorkspacePage;
  draft: MutableRefObject<WorkspaceDraft | undefined>;
  d: Snapshot;
  initialState: State;
  catalogCache: MutableRefObject<WorkspaceCatalog | undefined>;
};

export { seed as prepareWorkspace };

export default function Workspace({ d, page, draft, initialState, catalogCache }: Props) {
  const { user } = useAuth();
  const [s, set] = useState(() => {
    const saved = draft.current;
    return saved && saved.userId === user?.id && saved.snapshotDate === d.today ? saved.state : initialState;
  });
  const [products, setProducts] = useState(() => {
    const cached = catalogCache.current;
    return cached?.userId === user?.id && cached?.revision === d.revision ? cached?.products : undefined;
  });
  const [catalogError, setCatalogError] = useState("");
  const catalogRequest = useRef<AbortController>();
  useEffect(() => () => catalogRequest.current?.abort(), []);
  const loadCatalog = () => {
    if (products || catalogRequest.current || !user) return;
    const controller = new AbortController();
    catalogRequest.current = controller;
    setCatalogError("");
    api
      .getQuery<Omit<WorkspaceCatalog, "userId">>(
        "/stats/workspace-preview",
        { view: "catalog" },
        controller.signal,
      )
      .then((catalog) => {
        if (controller.signal.aborted) return;
        if (catalog.revision !== d.revision) {
          setCatalogError("Срез обновился. Перезагрузите кассу");
          return;
        }
        catalogCache.current = { ...catalog, userId: user.id };
        setProducts(catalog.products);
      })
      .catch(() => {
        if (!controller.signal.aborted) setCatalogError("Не удалось загрузить каталог");
      })
      .finally(() => {
        if (catalogRequest.current === controller) catalogRequest.current = undefined;
      });
  };
  const current = useRef(s);
  const [stack, nav] = useState<View[]>([]);
  const [error, warn] = useState("");
  const [today, setToday] = useState(now);
  useEffect(() => {
    const update = () => setToday(now());
    const timer = window.setInterval(update, 30000);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);
  useLayoutEffect(() => {
    nav([]);
    warn("");
    document.querySelector(".kassa-main")?.scrollTo(0, 0);
    window.scrollTo(0, 0);
  }, [page]);
  const [period, setPeriod] = useState<Period>({ from: shift(d.today, -29), to: today });
  const accounts = useMemo(
    () => [
      ...new Set([...d.balances.map((b) => b.account), ...d.movements.map((m) => m.account), ...payAccounts]),
    ],
    [d],
  );
  const view = stack.at(-1);
  const open = (v: View) => {
    warn("");
    nav((prev) => [...prev, v]);
  };
  const back = () => {
    warn("");
    nav((prev) => prev.slice(0, -1));
  };
  const close = () => {
    warn("");
    nav([]);
  };
  const commit = (fn: Action, next?: View | "back" | "stay") => {
    if (current.current !== s) return;
    try {
      const updated = structuredClone(s);
      fn(updated);
      current.current = updated;
      if (user) draft.current = { userId: user.id, snapshotDate: d.today, state: updated };
      set(updated);
      warn("");
      if (next === "back") back();
      else if (next !== "stay") nav(next ? [next] : []);
    } catch (e) {
      warn(e instanceof Error ? e.message : "Проверьте данные");
    }
  };
  useEffect(() => {
    if (!view) return;
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        back();
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [view]);
  useEffect(() => {
    if (error)
      requestAnimationFrame(() => document.querySelector(".wp-error")?.scrollIntoView({ block: "nearest" }));
  }, [error]);
  return (
    <Context.Provider
      value={{
        d: products ? { ...d, products } : d,
        catalog: { ready: !!products, error: catalogError, load: loadCatalog },
        s,
        open,
        back,
        close,
        commit,
        today,
        accounts,
        period,
        setPeriod,
        inPeriod: (day) => (!period.from || day.slice(0, 10) >= period.from) && day.slice(0, 10) <= period.to,
      }}
    >
      <div className="wp-shell">
        <div hidden={page !== "queue"}>
          <Queue />
        </div>
        {page === "companies" && (
          <div>
            <Companies />
          </div>
        )}
        {page === "finance" && (
          <div>
            <Finance />
          </div>
        )}
      </div>
      {view && (
        <DialogContext.Provider
          value={{ nest: stack.length > 1, back, error }}
          key={stack.length + view.kind + ("id" in view ? view.id : "")}
        >
          {view.kind === "sale" ? (
            <SaleDetail id={view.id} />
          ) : ["issue", "expense", "flow", "lines", "reconcile", "referral", "referralList", "referralContact"].includes(view.kind) ? (
            <FinanceDialog view={view} actor={user?.name || "Дима"} />
          ) : (
            <CompanyDialog view={view} actor={user?.name || "Дима"} />
          )}
        </DialogContext.Provider>
      )}
    </Context.Provider>
  );
}
