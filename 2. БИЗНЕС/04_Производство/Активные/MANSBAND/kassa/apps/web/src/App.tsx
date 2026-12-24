import { lazy, Suspense, useEffect, useState, useRef } from "react";
import { TaskPushButton } from "./components/TaskPushButton";
import { api, ApiError, USE_MOCK } from "./api/client";
import { StoreProvider, confirmFormLeave } from "./store";
import { useAuth } from "./auth/AuthContext";
import { Layout, SHOW_SHIFT_CLOSE, type Route } from "./components/Layout";
import type { WorkspaceDraft, WorkspacePage, WorkspaceCatalog } from "./workspace/main";
import type { Snapshot, State } from "./workspace/model";
import type { DealKind } from "./data/types";
import { parseAnalyticsPage, type AnalyticsPage } from "./lib/labels";

const loadWorkspace = () => import("./workspace/main");
const Workspace = lazy(loadWorkspace);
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

// The existing endpoint checks the individual account on both HEAD and GET.
function useWorkspaceAccess() {
  const { user } = useAuth();
  const [result, setResult] = useState<{ id: string; allowed: boolean | "error" }>();
  const [attempt, setAttempt] = useState(0);
  const id = user?.role === "logist" ? user.id : null;
  useEffect(() => {
    if (!id || USE_MOCK) return;
    const ctrl = new AbortController();
    api.head("/stats/workspace-preview", ctrl.signal)
      .then(() => { if (!ctrl.signal.aborted) setResult({ id, allowed: true }); })
      .catch((err) => {
        if (!ctrl.signal.aborted) setResult({ id, allowed: err instanceof ApiError && err.status === 403 ? false : "error" });
      });
    return () => ctrl.abort();
  }, [id, attempt]);
  return {
    allowed: id && !USE_MOCK ? (result?.id === id ? result.allowed : undefined) : user?.role === "admin",
    retry: () => { setResult(undefined); setAttempt(v => v + 1); },
  };
}

type WorkspaceData =
  | { snapshot: Snapshot; initialState: State }
  | { message: string };

function useWorkspaceData(userId: string | undefined, allowed: boolean) {
  const [result, setResult] = useState<{ userId: string; value: WorkspaceData }>();
  const [attempt, setAttempt] = useState(0);
  const requestId = allowed ? userId : undefined;

  useEffect(() => {
    if (!requestId) return;
    const controller = new AbortController();
    // The compact snapshot is loaded once per session, as soon as access is known.
    const done = (value: WorkspaceData) => {
      if (!controller.signal.aborted) setResult({ userId: requestId, value });
    };
    const timer = window.setTimeout(() => {
      Promise.all([api.getQuery<Snapshot>("/stats/workspace-preview", { view: "panel" }, controller.signal), loadWorkspace()])
        .then(([snapshot, module]) => {
          if (controller.signal.aborted) return;
          if (snapshot.version !== 1) throw new Error("Unknown snapshot version");
          done({ snapshot, initialState: module.prepareWorkspace(snapshot) });
        })
        .catch((err) => done({
          message: err instanceof ApiError && err.status === 403 ? "Нет доступа" : "Не удалось загрузить панель",
        }));
    }, 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [requestId, attempt]);

  return {
    result: result?.userId === userId ? result?.value : undefined,
    retry: () => { setResult(undefined); setAttempt(v => v + 1); },
  };
}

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
  boardDealNumber?: string | null;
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
  "workspace",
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
  workspacePage?: WorkspacePage;
  passwordFor?: string;
  analyticsPage: AnalyticsPage;
  kind: DealKind | null;
  sourceDealNumber: number | null;
  boardGroup: string | null;
  boardStatus: string | null;
  boardDealNumber: string | null;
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
  if (route === "workspace") {
    const page = parts[1];
    return { ...EMPTY, route, workspacePage: page === "companies" || page === "finance" ? page : "queue" };
  }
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
      boardDealNumber: parts[3] ? parts[3].slice(0, 384) : null,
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
  const workspace = useWorkspaceAccess();
  const workspaceDraft = useRef<WorkspaceDraft>();
  const workspaceCatalog = useRef<WorkspaceCatalog>();
  const blocked = isLogist && state.route !== "workspace" && !LOGIST_ROUTES.has(state.route);
  const route = blocked ? "board" : state.route;
  const workspaceData = useWorkspaceData(user?.id, workspace.allowed === true);
  const workspaceResult = workspaceData.result;
  const workspaceMessage = workspaceResult && "message" in workspaceResult ? workspaceResult.message : undefined;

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
        showWorkspace={workspace.allowed === true}
        setRoute={setRoute}
        onBoard={goBoard}
        onHome={() => goBoard("all", boardHome)}
      >
        {!USE_MOCK && <TaskPushButton inTasks={route === "tasks"} />}
        <Suspense fallback={<p className="text-mute" role="status">Загрузка…</p>}>
        {route === "workspace" && workspace.allowed !== true ? (
          <p className="text-mute" role="status">
            {workspace.allowed === "error" ? (
              <>Не удалось проверить доступ. <button className="underline" onClick={workspace.retry}>Повторить</button></>
            ) : workspace.allowed === false ? "Нет доступа" : "Загрузка…"}
          </p>
        ) : route === "workspace" ? (
          workspaceResult && "snapshot" in workspaceResult ? (
            <Workspace
              page={state.workspacePage ?? "queue"}
              draft={workspaceDraft}
              catalogCache={workspaceCatalog}
              d={workspaceResult.snapshot}
              initialState={workspaceResult.initialState}
            />
          ) : (
            <p className="text-mute" role="status">
              {workspaceMessage ?? "Загрузка…"}
              {workspaceMessage === "Не удалось загрузить панель" && (
                <button className="ml-2 underline" onClick={workspaceData.retry}>Повторить</button>
              )}
            </p>
          )
        ) : <Screens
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
        />}
        </Suspense>
      </Layout>
    </StoreProvider>
  );
}
