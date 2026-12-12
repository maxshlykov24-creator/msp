import { lazy, Suspense, useEffect, useState } from "react";
import { TaskPushButton } from "./components/TaskPushButton";
import { USE_MOCK } from "./api/client";
import { StoreProvider, confirmFormLeave } from "./store";
import { useAuth } from "./auth/AuthContext";
import { Layout, SHOW_SHIFT_CLOSE, type Route } from "./components/Layout";
import type { DealKind } from "./data/types";
import { parseAnalyticsPage, type AnalyticsPage } from "./lib/labels";

const SettingsScreen = lazy(() => import("./views/SettingsScreen").then(m => ({ default: m.SettingsScreen })));
const MessageTemplates = lazy(() => import("./views/MessageTemplates").then(m => ({ default: m.MessageTemplates })));
const HistoryScreen = lazy(() => import("./views/AuditRoles").then(m => ({ default: m.HistoryScreen })));
const RolesScreen = lazy(() => import("./views/AuditRoles").then(m => ({ default: m.RolesScreen })));
const TasksMovements = lazy(() => import("./views/TasksMovements").then(m => ({ default: m.TasksMovements })));
const SuitFrontReview = lazy(() => import("./views/SuitFrontReview").then(m => ({ default: m.SuitFrontReview })));
const ProductCheck = lazy(() => import("./views/ProductCheck").then(m => ({ default: m.ProductCheck })));
const ShiftClose = lazy(() => import("./views/ShiftClose").then(m => ({ default: m.ShiftClose })));
const Dashboard = lazy(() => import("./views/Dashboard").then(m => ({ default: m.Dashboard })));
const MishaQueue = lazy(() => import("./views/MishaQueue").then(m => ({ default: m.MishaQueue })));
const EdwinQueue = lazy(() => import("./views/EdwinQueue").then(m => ({ default: m.EdwinQueue })));
const Certificates = lazy(() => import("./views/Certificates").then(m => ({ default: m.Certificates })));
const DealsBoard = lazy(() => import("./views/DealsBoard").then(m => ({ default: m.DealsBoard })));
const NewDeal = lazy(() => import("./views/NewDeal").then(m => ({ default: m.NewDeal })));
const CrmAnalytics = lazy(() => import("./views/CrmAnalytics").then(m => ({ default: m.CrmAnalytics })));
const PhotoReview = lazy(() => import("./views/PhotoReview"));

function Screens({
  route,
  analyticsPage,
  passwordFor,
  setRoute,
  kind,
  sourceDealNumber,
  boardGroup,
  boardStatus,
  boardDealNumber,
  origin,
  navSeq,
  goBoard,
  goNew,
}: {
  route: Route;
  analyticsPage: AnalyticsPage;
  passwordFor?: string;
  setRoute: (r: Route) => void;
  kind?: DealKind | null;
  sourceDealNumber?: number | null;
  boardGroup?: string | null;
  boardStatus?: string | null;
  boardDealNumber?: number | null;
  origin?: string | null;
  navSeq: number;
  goBoard: (group: string, status: string) => void;
  goNew: (kind?: DealKind, sourceNumber?: number) => void;
}) {
  switch (route) {
    case "board":
      return (
        <DealsBoard
          onNew={() => goNew()}
          onReturnExchange={(k, n) => goNew(k, n)}
          initialGroup={boardGroup}
          initialStatus={boardStatus}
          onBoardChange={goBoard}
          initialDealNumber={boardDealNumber}
          origin={origin}
        />
      );
    case "new":
      // key по счётчику навигации: повторный клик «Новая заявка» из открытой
      // формы возвращает к выбору вида, а не оставляет заполненный черновик.
      return (
        <NewDeal
          key={`new-${navSeq}`}
          onClose={() => setRoute("board")}
          initialKind={kind}
          sourceDealNumber={sourceDealNumber}
        />
      );
    case "certificates":
      return <Certificates />;
    // Заявку открываем с пометкой, откуда пришли: по закрытию карточки
    // возвращаемся в ту же очередь, а не на «Все заявки».
    case "queue":
      return <EdwinQueue />;
    case "misha":
      return <MishaQueue />;
    case "shift":
      return <ShiftClose />;
    case "dashboard":
      return <Dashboard />;
    case "crm-analytics":
      return <CrmAnalytics page={analyticsPage} />;
    case "products":
      return <ProductCheck />;
    case "suits":
      return <ProductCheck initialSection="suits" />;
    case "suit-front-review":
      return <SuitFrontReview />;
    case "photo-review":
      return <Suspense fallback={<p className="text-mute">Загрузка проверки фото…</p>}><PhotoReview /></Suspense>;
    case "tasks":
      return <TasksMovements />;
    case "history":
    case "audit":
      return <HistoryScreen />;
    case "roles":
      return <RolesScreen />;
    case "message-templates":
      return <MessageTemplates />;
    case "settings":
      return <SettingsScreen key={passwordFor ?? "default"} passwordFor={passwordFor} />;
  }
}

const ROUTES: Route[] = [
  "board",
  "new",
  "certificates",
  "queue",
  "misha",
  "shift",
  "dashboard",
  "crm-analytics",
  "products",
  "suits",
  "suit-front-review",
  "photo-review",
  "tasks",
  "history",
  "roles",
  "settings",
  "message-templates",
  "audit",
];
const LOGIST_ROUTES = new Set<Route>(["board", "products", "suits", "suit-front-review", "photo-review", "tasks", "dashboard"]);

interface HashState {
  route: Route;
  passwordFor?: string;
  analyticsPage: AnalyticsPage;
  kind: DealKind | null;
  sourceDealNumber: number | null;
  boardGroup: string | null;
  boardStatus: string | null;
  boardDealNumber: number | null;
  /** Откуда открыли заявку — туда и вернём по закрытию карточки. */
  origin: string | null;
}

const EMPTY: Omit<HashState, "route"> = {
  analyticsPage: "home",
  kind: null,
  sourceDealNumber: null,
  boardGroup: null,
  boardStatus: null,
  boardDealNumber: null,
  origin: null,
};

function parseHash(): HashState {
  const raw = window.location.hash.replace("#", "");
  const parts = raw.split("/");
  const base = parts[0];
  // Старый пункт меню «Ведомость САР» живёт только в очереди колл-менеджера.
  if (base === "sary") {
    if (window.location.hash !== "#tasks/crm/pending") {
      window.location.replace("#tasks/crm/pending");
    }
    return { ...EMPTY, route: "tasks" };
  }
  if (base === "mailing-analytics") {
    window.history.replaceState(null, "", "#crm-analytics/mailings");
    return { ...EMPTY, route: "crm-analytics", analyticsPage: "mailings" };
  }
  const route = (ROUTES.includes(base as Route) ? base : "board") as Route;
  if (route === "settings" && parts[1] === "passwords") {
    return { ...EMPTY, route, passwordFor: parts[2] ?? "" };
  }
  if (route === "crm-analytics") return { ...EMPTY, route, analyticsPage: parseAnalyticsPage(parts[1]) };
  if (route === "board") {
    return {
      ...EMPTY,
      route,
      boardGroup: parts[1] || null,
      boardStatus: parts[2] || null,
      boardDealNumber: parts[3] && Number.isFinite(Number(parts[3])) ? Number(parts[3]) : null,
      origin: parts[4] || null,
    };
  }
  if (route === "new") {
    const kind = (parts[1] as DealKind) || null;
    const n = parts[2] ? Number(parts[2]) : NaN;
    return {
      ...EMPTY,
      route,
      kind,
      sourceDealNumber: Number.isFinite(n) ? n : null,
    };
  }
  return { ...EMPTY, route };
}

export default function App() {
  const { user } = useAuth();
  const isLogist = user?.role === "logist";
  const boardHome = isLogist || user?.role === "admin" ? "all" : "open";
  const [state, setState] = useState<HashState>(parseHash);
  const [navSeq, setNavSeq] = useState(0);
  const blocked = isLogist && !LOGIST_ROUTES.has(state.route);
  const route = blocked ? "board" : state.route;

  useEffect(() => {
    let accepted = location.hash;
    const onHash = () => {
      if (!confirmFormLeave()) { history.replaceState(null, "", location.pathname + location.search + accepted); return; }
      accepted = location.hash;
      setState(parseHash());
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  useEffect(() => {
    if (!blocked) return;
    setState({ ...EMPTY, route: "board", boardGroup: "all", boardStatus: "all" });
    window.history.replaceState(null, "", "#board/all/all");
  }, [blocked]);

  useEffect(() => {
    if (SHOW_SHIFT_CLOSE || state.route !== "shift") return;
    setState({ ...EMPTY, route: "board", boardGroup: "all", boardStatus: boardHome });
    window.location.hash = `board/all/${boardHome}`;
  }, [state.route, boardHome]);

  const setRoute = (r: Route) => {
    if (!confirmFormLeave()) return;
    setNavSeq((n) => n + 1);
    setState({ ...EMPTY, route: r });
    window.location.hash = r;
  };
  const goBoard = (group: string, status: string) => {
    if (!confirmFormLeave()) return;
    setState({ ...EMPTY, route: "board", boardGroup: group, boardStatus: status });
    window.location.hash = `board/${group}/${status}`;
  };
  const goNew = (kind?: DealKind, sourceNumber?: number) => {
    if (!confirmFormLeave()) return;
    setNavSeq((n) => n + 1);
    const hash = kind
      ? sourceNumber != null
        ? `new/${kind}/${sourceNumber}`
        : `new/${kind}`
      : "new";
    setState({
      ...EMPTY,
      route: "new",
      kind: kind ?? null,
      sourceDealNumber: sourceNumber ?? null,
    });
    window.location.hash = hash;
  };

  return (
    <StoreProvider>
      <Layout
        route={route}
        setRoute={setRoute}
        onBoard={goBoard}
        onHome={() => goBoard("all", boardHome)}
      >
        {!USE_MOCK && <TaskPushButton inTasks={route === "tasks"} />}
        <Suspense fallback={<p className="text-mute" role="status">Загрузка…</p>}>
        <Screens
          route={route}
          analyticsPage={state.analyticsPage}
          passwordFor={state.passwordFor}
          setRoute={setRoute}
          kind={state.kind}
          sourceDealNumber={state.sourceDealNumber}
          boardGroup={state.boardGroup}
          boardStatus={state.boardStatus}
          boardDealNumber={state.boardDealNumber}
          origin={state.origin}
          navSeq={navSeq}
          goBoard={goBoard}
          goNew={goNew}
        />
        </Suspense>
      </Layout>
    </StoreProvider>
  );
}
