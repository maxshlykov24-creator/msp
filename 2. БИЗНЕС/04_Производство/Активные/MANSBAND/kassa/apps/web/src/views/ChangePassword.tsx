import { useState } from "react";
import { Button, Field } from "../components/ui";
import { useAuth } from "../auth/AuthContext";
import { ApiError, isPhone } from "../api/client";
import { ThemeToggle } from "../lib/theme";

export interface PasswordInvitation { id: string; secret: string; login: string }

export function ChangePassword({ invitation, onClose, onSaved }: { invitation?: PasswordInvitation; onClose?: () => void; onSaved?: (id: string) => void }) {
  const { changePassword, redeem, logout } = useAuth();
  const [currentPassword, setCurrent] = useState("");
  const [newPassword, setNew] = useState("");
  const [repeat, setRepeat] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (newPassword.length < 8) return setError("Минимум 8 символов");
    if (newPassword !== repeat) return setError("Пароли не совпадают");
    setBusy(true);
    try {
      const account = invitation
        ? await redeem(invitation.id, invitation.secret, newPassword)
        : await changePassword(currentPassword, newPassword);
      onSaved?.(account.id);
      onClose?.();
    } catch (err) {
      if (err instanceof ApiError && (err.status === 0 || err.status === 408)) {
        setError("Связь прервалась. Если ты уже нажал «Сохранить», попробуй войти со своим новым паролем.");
      } else setError(err instanceof Error ? err.message : "Не удалось сохранить пароль");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center p-4 bg-ink-950">
      <div className="fixed top-4 right-4 z-10">
        <ThemeToggle />
      </div>
      <form autoComplete={isPhone() ? "on" : "off"} onSubmit={submit} className="card p-8 w-full max-w-sm">
        <div className="text-center mb-6">
          <div className="text-xl font-extrabold text-white">Смена пароля</div>
          <div className="field-label mt-1">{invitation ? `Новый пароль для ${invitation.login}` : "Задайте новый пароль для входа"}</div>
        </div>
        <div className="space-y-4">
          {!invitation && <Field label="Текущий пароль" required>
            <input className="input" type="password" autoComplete={isPhone() ? "current-password" : "off"} value={currentPassword} onChange={(e) => setCurrent(e.target.value)} autoFocus />
          </Field>}
          <Field label="Новый пароль" required hint="Минимум 8 символов">
            <input className="input" type="password" autoFocus={!!invitation} autoComplete={isPhone() ? "new-password" : "off"} maxLength={256} value={newPassword} onChange={(e) => setNew(e.target.value)} />
          </Field>
          <Field label="Повторите новый пароль" required>
            <input className="input" type="password" autoComplete={isPhone() ? "new-password" : "off"} maxLength={256} value={repeat} onChange={(e) => setRepeat(e.target.value)} />
          </Field>
          {error && <div role="alert" className="text-[13px] text-red-400">{error}</div>}
          <Button type="submit" className="w-full" disabled={busy}>
            {busy ? "Сохранение…" : invitation ? "Сохранить и войти" : "Сохранить"}
          </Button>
          <button type="button" disabled={busy} onClick={() => { logout(); onClose?.(); }} className="w-full text-[13px] text-mute hover:text-white">
            {invitation ? "Вернуться ко входу" : "Выйти"}
          </button>
        </div>
      </form>
    </div>
  );
}
