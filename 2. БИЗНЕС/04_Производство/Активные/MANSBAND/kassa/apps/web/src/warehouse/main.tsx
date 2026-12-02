import { createRoot } from "react-dom/client";
import "../index.css";
import { AuthProvider, useAuth } from "../auth/AuthContext";
import { ThemeProvider } from "../lib/theme";
import { Login } from "../views/Login";
import { ChangePassword } from "../views/ChangePassword";
import { OrderPanel } from "./OrderPanel";
import { canEmbed, pilot, warehouseSource } from "./pilot";

const source = warehouseSource();
function StockGate() {
  const { user, loading } = useAuth();
  if (loading) return <main className="wh">Проверяем вход в кассу…</main>;
  if (!user) return <Login/>;
  if (user.mustChangePassword) return <ChangePassword/>;
  return <OrderPanel source={source}/>;
}
const params = new URLSearchParams(location.search);
const lead = params.get("lead") || params.get("entity_id") || params.get("id");
const root = createRoot(document.getElementById("root")!);
if (!canEmbed() || lead !== String(pilot.lead)) {
  root.render(<main className="wh"><h1>Склад</h1><p>Этот пробный экран доступен в тестовой сделке MANSBAND.</p></main>);
} else {
  root.render(<ThemeProvider><AuthProvider><StockGate/></AuthProvider></ThemeProvider>);
}
