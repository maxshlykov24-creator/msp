import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight, ClipboardList } from "lucide-react";
import { TASK_FLOW, TASK_QUEUES, taskDueLabel, isTaskOverdue, taskDeadline, type Task } from "@kassa/shared";
import { api } from "../api/client";
import { TaskInstruction } from "./TaskDetail";
import { Button, Modal } from "./ui";
import { CreateTaskForm, type CreatedTask } from "./CreateTaskForm";

const KIND_LABEL = new Map(TASK_FLOW.map((rule) => [rule.kind, rule.label]));
const ROLE_LABEL = new Map(TASK_QUEUES.map((queue) => [queue.role, queue.short]));

function moscowToday(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Moscow" }).format(new Date());
}

function dueOf(task: Task): string {
  return taskDeadline(task);
}

function isOverdue(task: Task, today: string): boolean {
  return isTaskOverdue(task, today);
}

function assigneeOf(task: Task): string {
  const name = task.metadata?.assigneeName;
  if (typeof name === "string" && name.trim()) return name.trim();
  return ROLE_LABEL.get(task.assigneeRole) ?? task.assigneeRole;
}

function TaskLine({ task, today, onOpen }: { task: Task; today: string; onOpen: () => void }) {
  const due = dueOf(task);
  const overdue = isOverdue(task, today);
  const kind = KIND_LABEL.get(task.kind) ?? task.kind;
  return (
    <button type="button" onClick={onOpen} className="w-full text-left rounded-lg border border-ink-700 bg-ink-900/60 px-3 py-2 hover:border-gold/60 focus-visible:outline focus-visible:outline-gold">
      <div className={`text-[14px] leading-snug ${overdue ? "text-red-300" : "text-white"}`}><TaskInstruction task={task} /></div>
      <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[12px] text-mute">
        <span>{kind}</span>
        <span>{assigneeOf(task)}</span>
        {due && <span className={overdue ? "text-red-300" : ""}>{overdue ? "Просрочено · до" : "до"} {taskDueLabel(task)}</span>}
        {task.status === "cancelled" && <span>отменена</span>}
        {task.status === "done" && task.completedAt && (
          <span>готово {task.completedAt.slice(0, 10).split("-").reverse().join(".")}</span>
        )}
      </div>
    </button>
  );
}

/** Кнопка «Задача» в заявке: открытые задачи, выполненные и создание. */
export function DealTasksButton({
  dealNumber,
  store,
  load = true,
  onCreated,
}: {
  dealNumber?: number;
  store: string;
  /** Не грузить список, пока заявки ещё нет на сервере. */
  load?: boolean;
  onCreated?: (task: CreatedTask) => void;
}) {
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [doneOpen, setDoneOpen] = useState(false);
  const [tasks, setTasks] = useState<Task[]>([]);

  const latestRequest = useRef(0);
  const today = moscowToday();

  const reload = useCallback(async () => {
    const request = ++latestRequest.current;
    if (!load || dealNumber == null) {
      setTasks([]);
      return;
    }
    try {
      const rows = await api.get<Task[]>(`/tasks?dealNumber=${dealNumber}`);
      if (request === latestRequest.current && Array.isArray(rows)) setTasks(rows);
    } catch {
      // Старый список оставляем: пустой ответ здесь выглядел бы как «задачи пропали».
    }
  }, [dealNumber, load]);

  useEffect(() => {
    let active = true;
    const refresh = () => { if (active && !document.hidden) void reload(); };
    void reload();
    const timer = window.setInterval(refresh, open ? 5000 : 60000);
    window.addEventListener("focus", refresh);
    window.addEventListener("kassa:tasks", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      active = false;
      latestRequest.current++;
      clearInterval(timer);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("kassa:tasks", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [reload, open]);
  useEffect(() => { setTasks([]); }, [dealNumber]);

  function openInQueue(task: Task) {
    setOpen(false);
    const status = task.status === "cancelled" ? "all" : task.status;
    const next = `#tasks/${task.assigneeRole}/${status}/${encodeURIComponent(task.id)}`;
    if (window.location.hash === next) window.dispatchEvent(new HashChangeEvent("hashchange"));
    else window.location.hash = next;
  }

  const openTasks = tasks.filter((task) => task.status === "pending");
  const doneTasks = tasks.filter((task) => task.status !== "pending");


  return (
    <>
      <button
        type="button"
        onClick={() => {
          setCreating(false);
          setDoneOpen(false);
          setOpen(true);
        }}
        className="relative inline-flex items-center gap-1.5 rounded-lg border border-ink-700 bg-ink-900 px-3 py-2 text-[13px] font-medium text-white hover:border-gold/40"
      >
        <ClipboardList size={15} className="text-gold" /> Задача
        {openTasks.length > 0 && <span aria-label={`Открытых задач: ${openTasks.length}`}
          className="absolute -right-1.5 -top-1.5 grid h-[18px] min-w-[18px] place-items-center rounded-full bg-red-500 px-1 text-[10px] font-bold text-white">
          {openTasks.length}
        </span>}
      </button>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title={
          <>
            Задачи
            {dealNumber != null && <span className="ml-2 text-[13px] font-normal text-mute">№{dealNumber}</span>}
          </>
        }
      >
        <div className="flex flex-col items-start gap-3">
          <div className="w-full">
            <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-mute">Открытые</div>
            {openTasks.length === 0 ? (
              <div className="text-[13px] text-mute">Открытых задач нет</div>
            ) : (
              <div className="space-y-1.5">
                {openTasks.map((task) => (
                  <TaskLine key={task.id} task={task} today={today} onOpen={() => openInQueue(task)} />
                ))}
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={() => setDoneOpen((value) => !value)}
            className="inline-flex items-center gap-1 text-[13px] text-mute hover:text-white"
          >
            {doneOpen ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
            Выполненные{doneTasks.length > 0 ? ` · ${doneTasks.length}` : ""}
          </button>
          {doneOpen && (
            <div className="w-full">
              {doneTasks.length === 0 ? (
                <div className="text-[13px] text-mute">Выполненных задач нет</div>
              ) : (
                <div className="space-y-1.5">
                  {doneTasks.map((task) => (
                    <TaskLine key={task.id} task={task} today={today} onOpen={() => openInQueue(task)} />
                  ))}
                </div>
              )}
            </div>
          )}

          {creating ? (
            <div className="w-full">
              <CreateTaskForm
                defaultStore={store}
                dealNumber={dealNumber}
                lockDealNumber={dealNumber != null}
                simple
                compact
              onCreated={(task) => {
                onCreated?.(task);
                setCreating(false);
                setTasks((prev) => {
                  const row = task as unknown as Task;
                  if (prev.some((item) => item.id === row.id)) return prev;
                  return [row, ...prev];
                });
                void reload();
              }}
              />
            </div>
          ) : (
            <Button type="button" onClick={() => setCreating(true)}>
              Создать задачу
            </Button>
          )}
        </div>
      </Modal>
    </>
  );
}
