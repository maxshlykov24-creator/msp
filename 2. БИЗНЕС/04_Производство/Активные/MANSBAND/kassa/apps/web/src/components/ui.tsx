import { useEffect, useState, type ButtonHTMLAttributes, type HTMLAttributes, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { getStageGroup } from "../lib/stageColors";
import { Select, opts } from "./Select";

export { Select, opts } from "./Select";
export type { SelectGroup, SelectOption } from "./Select";

type Variant = "primary" | "ghost" | "outline" | "danger" | "subtle";

export function Button({
  variant = "primary",
  className = "",
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant }) {
  const base =
    "inline-flex items-center justify-center gap-2 rounded-[10px] font-semibold text-[14px] px-4 py-2.5 transition-[background-color,border-color,box-shadow,transform] duration-200 ease-[cubic-bezier(0.25,1,0.5,1)] active:scale-[0.98] disabled:opacity-40 disabled:cursor-not-allowed";
  const styles: Record<Variant, string> = {
    primary: "bg-gold text-ink-950 hover:bg-gold-soft shadow-glow",
    ghost: "text-mute-soft hover:bg-ink-800",
    outline: "border border-ink-600 text-mute-soft hover:border-gold/50 hover:text-white",
    danger: "border border-white/30 text-white hover:bg-white/10",
    subtle: "bg-ink-700 text-white hover:bg-ink-600",
  };
  return (
    <button className={`${base} ${styles[variant]} ${className}`} {...rest}>
      {children}
    </button>
  );
}

export function Card({ className = "", children, ...rest }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={`card p-5 ${className}`} {...rest}>
      {children}
    </div>
  );
}

export function ContactDeclinedField({ checked, onChange }: { checked: boolean; onChange: (value: boolean) => void }) {
  return (
    <label className="inline-flex items-center gap-2 text-sm text-white cursor-pointer">
      <input type="checkbox" className="h-4 w-4" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      Отказался
    </label>
  );
}

export function Field({
  label,
  children,
  hint,
  required,
}: {
  label: string;
  children: ReactNode;
  hint?: string;
  required?: boolean;
}) {
  return (
    <label className="block">
      <div className="field-label flex items-center gap-1">
        {label}
        {required && <span className="text-gold">*</span>}
      </div>
      {children}
      {hint && <div className="hint-only text-[12px] text-mute/70 mt-1">{hint}</div>}
    </label>
  );
}

// Монохромная система бейджей: иерархия задаётся «заливкой», а не цветом.
const toneMap: Record<string, string> = {
  gold: "bg-white/15 text-white",
  green: "bg-white text-ink-950 font-semibold", // успех/готово — самый «плотный»
  red: "border border-ink-500 text-mute-soft bg-transparent", // провал/негатив — контур
  blue: "bg-white/10 text-mute-soft",
  gray: "bg-ink-600 text-mute-soft",
  amber: "bg-white/12 text-white/90", // в работе
};

export function Badge({
  tone = "gray",
  children,
}: {
  tone?: keyof typeof toneMap;
  children: ReactNode;
}) {
  return <span className={`chip ${toneMap[tone]}`}>{children}</span>;
}

/** Бейдж этапа amoCRM — палитра в CSS, светлая тема читается отдельно. */
export function StageBadge({
  stage,
  className = "",
  options,
  onChange,
  disabled = false,
  compact = false,
}: {
  stage: string;
  className?: string;
  options?: string[];
  onChange?: (stage: string) => void;
  disabled?: boolean;
  /** Высота кнопки «Сохранить», тот же вид, что у бейджа в шапке. */
  compact?: boolean;
}) {
  const group = getStageGroup(stage);
  if (options && onChange) return (
    <Select
      value={stage}
      onChange={onChange}
      options={opts(...(options.includes(stage) ? options : [stage, ...options]))}
      className="w-fit shrink-0 self-center"
      triggerClassName={`stage-select-trigger stage-tone stage-tone-${group} ${compact ? "stage-select-dock" : ""} ${className}`}
      fitLabel
      colorOptions
      disabled={disabled}
      size={compact ? "sm" : "md"}
      ariaLabel="Изменить этап заявки"
      menuMinWidth={260}
    />
  );
  return (
    <span
      title={stage}
      className={`chip stage-tone stage-tone-${group} font-medium tracking-[0.01em] max-w-full truncate ${className}`.trim()}
    >
      {stage}
    </span>
  );
}

export function Modal({
  open,
  onClose,
  children,
  title,
  wide,
  /** Почти на весь экран — карточка заявки из задач. */
  xl,
  /** Справа в шапке, перед крестиком. Статус заявки живёт здесь, рядом с номером. */
  aside,
  /** Шапка только с крестиком: номер и вид заявки рисует сама карточка. */
  closeOnly = false,
}: {
  open: boolean;
  onClose: () => void;
  children: ReactNode;
  title?: ReactNode;
  wide?: boolean;
  xl?: boolean;
  aside?: ReactNode;
  closeOnly?: boolean;
}) {
  const [mounted, setMounted] = useState(open);
  const [shown, setShown] = useState(open);

  useEffect(() => {
    if (open) {
      setMounted(true);
      const id = requestAnimationFrame(() => {
        requestAnimationFrame(() => setShown(true));
      });
      return () => cancelAnimationFrame(id);
    }
    setShown(false);
    const timer = window.setTimeout(() => setMounted(false), 400);
    return () => window.clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    if (!mounted) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, [mounted]);

  if (!mounted) return null;
  const width = xl ? "max-w-5xl" : wide ? "max-w-3xl" : "max-w-lg";
  return createPortal(
    <div className={`kassa-ov ${shown ? "on" : ""}`}>
      <div className="kassa-ov-hit" onClick={onClose} />
      <div className={`kassa-modal ${width} ${xl ? "max-h-[94vh]" : "max-h-[90vh]"}`}>
        {(title || closeOnly) && (
          <div className="px-6 py-4 border-b border-ink-700 flex items-center justify-between shrink-0">
            <h3 className="text-lg font-bold text-white min-w-0">{title}</h3>
            <div className="flex items-center gap-2 shrink-0">
              {aside}
              <button type="button" onClick={onClose} className="kassa-modal-x" aria-label="Закрыть">
                ×
              </button>
            </div>
          </div>
        )}
        <div className={`kassa-modal-body ${xl ? "p-4 sm:p-5" : "p-6"}`}>{children}</div>
      </div>
    </div>,
    document.body
  );
}

export function StatTile({
  label,
  value,
  tone = "gold",
  sub,
}: {
  label: string;
  value: string;
  tone?: keyof typeof toneMap;
  sub?: string;
}) {
  const accent: Record<string, string> = {
    gold: "text-white",
    green: "text-white",
    red: "text-white",
    blue: "text-white",
    gray: "text-white",
    amber: "text-white",
  };
  return (
    <div className="card stat-tile p-4">
      <div className="field-label">{label}</div>
      <div className={`text-2xl font-extrabold ${accent[tone]}`}>{value}</div>
      {sub && <div className="text-[12px] text-mute mt-1">{sub}</div>}
    </div>
  );
}
