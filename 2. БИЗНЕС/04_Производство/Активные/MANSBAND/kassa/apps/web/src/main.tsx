import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import { DayStoreGate } from "./components/DayStore";
import { Button } from "./components/ui";
import App from "./App.tsx";
import { AuthProvider, useAuth } from "./auth/AuthContext";
import { HintsProvider } from "./lib/hints";
import { ThemeProvider } from "./lib/theme";
import { Login } from "./views/Login";
import { ChangePassword, type PasswordInvitation } from "./views/ChangePassword";

function readInvitation(): PasswordInvitation | undefined {
  const hash = window.location.hash;
  if (!hash) return window.history.state?.passwordInvitation;
  if (!hash.startsWith("#set-password?")) return;
  const params = new URLSearchParams(hash.slice(hash.indexOf("?") + 1));
  return { id: params.get("id") ?? "", secret: params.get("key") ?? "", login: params.get("login") ?? "" };
}

function Gate() {
  const [invitation, setInvitation] = useState(readInvitation);
  const [savedFor, setSavedFor] = useState("");
  useEffect(() => {
    const receive = () => {
      const current = readInvitation();
      if (current && window.location.hash.startsWith("#set-password?")) {
        // Keep the invitation on this history entry across reloads, outside the address bar.
        window.history.replaceState({ passwordInvitation: current }, "", window.location.pathname + window.location.search);
      }
      setInvitation(current);
      setSavedFor("");
    };
    receive();
    window.addEventListener("hashchange", receive);
    return () => window.removeEventListener("hashchange", receive);
  }, []);
  function closeInvitation() {
    if (readInvitation()) window.history.replaceState(null, "", window.location.pathname + window.location.search);
    setInvitation(undefined);
  }
  const { user, loading } = useAuth();
  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-ink-950 text-mute">Загрузка…</div>
    );
  }
  if (invitation) return <ChangePassword key={invitation.secret} invitation={invitation} onClose={closeInvitation} onSaved={setSavedFor} />;
  if (!user) return <Login />;
  if (user.mustChangePassword) return <ChangePassword onSaved={setSavedFor} />;
  if (savedFor === user.id) return (
    <div className="min-h-screen flex items-center justify-center p-4 bg-ink-950">
      <section className="card p-8 w-full max-w-sm space-y-4">
        <h1 className="text-xl font-extrabold text-white">Пароль сохранён</h1>
        <p>При следующем входе используй логин <strong>{user.login}</strong> и свой новый пароль.</p>
        <Button onClick={() => setSavedFor("")}>Перейти в кассу</Button>
      </section>
    </div>
  );
  return <DayStoreGate key={user.id}><App /></DayStoreGate>;
}

/** Старый SW кэшировал index.html → Safari получал битые JS. Снимаем до монтирования React. */
async function clearStaleClient(): Promise<void> {
  try {
    if ("serviceWorker" in navigator) {
      await navigator.serviceWorker.register("/sw.js",{updateViaCache:"none"});
    }
    if (typeof caches !== "undefined") {
      const keys = await caches.keys();
      await Promise.all(keys.filter(k=>k.startsWith("kassa-shell")).map((k) => caches.delete(k)));
    }
  } catch {
    // private mode / нет Cache API
  }
}

async function boot() {
  void clearStaleClient();
  const root = document.getElementById("root");
  if (!root) return;
  createRoot(root).render(
    <StrictMode>
      <ThemeProvider>
        <HintsProvider>
          <AuthProvider>
            <Gate />
          </AuthProvider>
        </HintsProvider>
      </ThemeProvider>
    </StrictMode>
  );
}

void boot();
