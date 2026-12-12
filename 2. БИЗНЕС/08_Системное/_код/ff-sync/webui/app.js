const $ = (id) => document.getElementById(id);
const state = {
  clients: [], lots: [], ships: [], asm: [],
  picked: new Set(), pickedShip: new Set(), pickedAsm: new Set(), asmGroup: "new", asmGroups: [],
  // поставки WB в таблице «Заказов»: строка поставки вместо пачки заданий
  asmSupplies: [],
  // поставки WB: выбранная поставка, выбранное грузоместо и отмеченные задания внутри
  wbSupplies: [], wbSupply: 0, wbBox: 0, wbPicked: new Set(), wbDetail: null, wbQuery: "",
  // выбор точки сдачи: город и поиск живут между открытиями окна поставки
  wbPointCity: "", wbPointQuery: "", wbPointTimer: 0,
};

function openCombo(input, list, fill) {
  fill("");
  list.hidden = false;
  if (input.value) input.select();
}

async function api(path, opts) {
  const res = await fetch(path, Object.assign({ headers: { "Content-Type": "application/json" } }, opts || {}));
  let data = null;
  try { data = await res.json(); } catch (e) { throw new Error("Сервер вернул непонятный ответ. Проверь результат операции перед повтором."); }
  if (!res.ok) {
    const error = new Error(data.detail || ("ошибка " + res.status));
    error.code = data.code;
    error.status = res.status;
    throw error;
  }
  if (data.ok === false) throw new Error(data.msg || "Операция не выполнена.");
  return data;
}

const num = (v, d) => (v === null || v === undefined || v === "" ? "—" : Number(v).toLocaleString("ru-RU", { maximumFractionDigits: d === undefined ? 2 : d }));
const esc = (s) => String(s === null || s === undefined ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

const TOAST_IDS = new Set(["aMsg", "syncNote", "wbMsg", "shMsg", "sMsg", "mMsg"]);
let toastTimer = 0;

function polite(text) {
  const raw = String(text || "").trim();
  if (raw === "уже идёт обработка") return "Сейчас идёт другая обработка. Подождите и нажмите ещё раз.";
  return raw;
}

function toast(text, kind) {
  const el = $("toast");
  if (!el) return;
  clearTimeout(toastTimer);
  const body = polite(text);
  if (!body) {
    el.hidden = true;
    $("toastText").textContent = "";
    return;
  }
  el.hidden = false;
  el.classList.remove("ok", "bad", "warn", "busy");
  if (kind) el.classList.add(kind);
  $("toastText").textContent = body;
  const ms = kind === "bad" || kind === "warn" ? 8000 : kind === "busy" ? 0 : 4000;
  if (ms) toastTimer = setTimeout(() => toast(""), ms);
}

$("toastClose").onclick = () => toast("");

function say(el, text, kind) {
  if (!el) return;
  if (TOAST_IDS.has(el.id)) {
    const body = polite(text);
    const shown = body && !kind && /…$/.test(body) ? "busy" : (kind || "");
    toast(body, shown);
    return;
  }
  el.textContent = text || "";
  el.classList.remove("ok", "bad", "warn");
  if (kind) el.classList.add(kind);
}

function syncSummary(res) {
  if (!res || !res.ok) return toast(polite((res && res.msg) || "Не обновилось."), "bad");
  const lines = (res.notes || []).map((n) => Array.isArray(n) ? n.filter(Boolean).join(" ") : String(n || "")).filter(Boolean);
  const none = lines.some((l) => l.includes("нет контрагентов"));
  const missing = lines.some((l) => /нет ключа|нет токена|отклон/i.test(l));
  let text = none ? "Новых контрагентов нет." : "Клиенты обновлены.";
  if (missing) text += "\nУ части кабинетов нет ключа маркетплейса.";
  toast(text, missing ? "warn" : "ok");
}

function shipSummary(res) {
  if (!res || !res.ok) return toast(polite((res && res.msg) || "Не обновилось."), "bad");
  const notes = res.notes || [];
  const bad = !!res.partial || (res.errors || []).length > 0;
  toast(bad ? "Отправления обновлены.\nЧасть кабинетов не ответила." : "Отправления обновлены.", bad ? "warn" : "ok");
}

function printSummary(pages, notes, title) {
  let text = (title || "Этикетки готовы") + ", " + pages + " шт.";
  const extra = String(notes || "").split("\n").map((line) => {
    const s = line.trim();
    if (!s) return "";
    if (s.includes("коробов нет")) return "Коробов нет, напечатаны только заказы.";
    if (s.includes("без грузоместа")) return "Часть заказов без короба. Этикетки напечатаны, QR короба нет.";
    if (s.includes("ещё не готовы")) return "Часть этикеток ещё не готова. Запроси ещё раз через минуту.";
    if (s.includes("слишком часто")) return "Площадка просит немного подождать.";
    if (s.includes("оплаты тарифа")) return "У клиента не оплачен доступ к стикерам.";
    if (s.includes("58")) return "Этикетки вписаны в ленту принтера.";
    if (s.includes("не отдал") || s.includes("Нет доступа") || s.includes("нераспознан")) return "Часть этикеток площадка не отдала.";
    return s;
  }).filter(Boolean);
  if (extra.length) text += "\n" + [...new Set(extra)].join("\n");
  toast(text, extra.length ? "warn" : "ok");
}

// вход

function renderLedgerSync(res) {
  const when = res.last_sync ? new Date(res.last_sync) : null;
  const stamp = when && !isNaN(when.getTime())
    ? when.toLocaleString("ru-RU", { timeZone: "Europe/Moscow", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
    : "ещё не проводилась";
  $("footerSync").textContent = "Синхронизация: " + stamp;
}

async function boot() {
  try {
    const me = await api("/api/me");
    $("who").textContent = me.login;
    restoreStockDate(me.login);
    $("login").classList.add("off");
    $("app").classList.add("on");
    syncDock();
    api("/api/ledger/sync-status").then(renderLedgerSync).catch(() => {
      $("footerSync").textContent = "Синхронизация: не удалось проверить";
    });
    await loadClients();
    await loadAsm();
    await loadIntake();
  } catch (e) {
    $("login").classList.remove("off");
    $("app").classList.remove("on");
  }
}

$("loginBtn").onclick = async () => {
  const err = $("loginErr");
  err.classList.remove("on");
  try {
    await api("/api/login", { method: "POST", body: JSON.stringify({ login: $("loginUser").value, password: $("loginPass").value }) });
    await boot();
  } catch (e) {
    err.textContent = e.message;
    err.classList.add("on");
  }
};
$("loginPass").addEventListener("keydown", (e) => { if (e.key === "Enter") $("loginBtn").click(); });
$("logoutBtn").onclick = async () => { await api("/api/logout", { method: "POST" }); location.reload(); };

// разделы

$("viewNav").onclick = (e) => {
  const btn = e.target.closest("button[data-view]");
  if (!btn) return;
  document.querySelectorAll("#viewNav button").forEach((b) => b.classList.toggle("active", b === btn));
  document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === "view-" + btn.dataset.view));
  syncDock();
  if (btn.dataset.view === "home") loadOverview();
  if (btn.dataset.view === "stock") loadLots();
  if (btn.dataset.view === "ships") loadShips();
  if (btn.dataset.view === "asm") loadAsm();
};

function syncDock() {
  const asm = !!document.querySelector("#view-asm.active");
  const stock = !!document.querySelector("#view-stock.active");
  const acts = $("dockAsm");
  const stockActs = $("dockStock");
  if (acts) acts.hidden = !asm;
  if (stockActs) stockActs.hidden = !stock;
  document.body.classList.toggle("dock-asm", asm || stock);
  if (!asm) hidePrintMenu();
}

function goView(name) {
  if (name === "ships") name = "asm";
  if (name === "asm" && $("dClient").value) {
    const c = state.clients.find((x) => String(x.id) === $("dClient").value);
    $("aClient").value = $("dClient").value;
    $("aClientQ").value = c ? c.name : $("dClientQ").value;
  }
  if (name === "stock" && $("dClient").value) {
    const c = state.clients.find((x) => String(x.id) === $("dClient").value);
    $("sClient").value = $("dClient").value;
    $("sClientQ").value = c ? c.name : $("dClientQ").value;
  }
  if (name === "bills") {
    const stock = document.querySelector('#viewNav button[data-view="stock"]');
    if (stock) stock.click();
    openBills();
    return;
  }
  const btn = document.querySelector('#viewNav button[data-view="' + name + '"]');
  if (btn) btn.click();
}

function setDashDays(days) {
  const to = new Date();
  const from = new Date();
  if (Number(days) > 0) from.setDate(from.getDate() - Number(days) + 1);
  $("dFrom").value = isoDay(from);
  $("dTo").value = isoDay(to);
}

function fillDashCombo(query) {
  const list = $("dClientList");
  if (!list) return;
  const items = clientMatches(query);
  list.innerHTML = items.map((c) => {
    const on = String(c.id) === String($("dClient").value);
    return `<button type="button" class="combo-item${c.id === "" ? " muted" : ""}${on ? " is-on" : ""}" data-id="${c.id}">${esc(c.name)}</button>`;
  }).join("") || `<div class="combo-item muted">Никого не нашлось</div>`;
}

function pickDashClient(id, name) {
  $("dClient").value = id || "";
  $("dClientQ").value = id ? name : "";
  $("dClientList").hidden = true;
  loadOverview();
}

function dashShare(el, rows, key) {
  const total = (rows || []).reduce((a, r) => a + (r.n || 0), 0) || 1;
  const labels = { wb: "WB", ozon: "Ozon", fbs: "FBS", fbo: "FBO" };
  const order = key === "marketplace" ? ["wb", "ozon"] : ["fbs", "fbo"];
  const by = Object.fromEntries((rows || []).map((r) => [r[key], r]));
  el.innerHTML = order.map((k) => {
    const n = (by[k] && by[k].n) || 0;
    return `<div class="share-row"><span>${labels[k]}</span><div class="share-bar"><i style="width:${Math.round(n * 100 / total)}%"></i></div><b>${num(n, 0)}</b></div>`;
  }).join("");
}

function fillDayRange(from, to, rows) {
  const map = {};
  (rows || []).forEach((r) => { map[r.day] = r; });
  const out = [];
  const cur = new Date(from + "T00:00:00");
  const end = new Date(to + "T00:00:00");
  while (cur <= end) {
    const k = isoDay(cur);
    out.push({ day: k, n: (map[k] && map[k].n) || 0, marks: (map[k] && map[k].marks) || 0 });
    cur.setDate(cur.getDate() + 1);
  }
  return out;
}

function renderDashChart(rows) {
  const svg = $("dChart");
  const tip = $("dChartTip");
  const box = $("dChartBox");
  if (!svg) return;
  const W = 1000, H = 220, L = 8, R = 8, T = 14, B = 26;
  const innerW = W - L - R, innerH = H - T - B;
  const max = Math.max(1, ...rows.map((r) => Math.max(r.n || 0, r.marks || 0)));
  const bw = innerW / Math.max(rows.length, 1);
  const yOf = (v) => T + innerH - (v / max) * innerH;
  const grid = [0.25, 0.5, 0.75, 1].map((p) => {
    const yy = T + innerH * (1 - p);
    return `<line class="grid-line" x1="${L}" y1="${yy}" x2="${W - R}" y2="${yy}"/>`;
  }).join("");
  const bars = rows.map((r, i) => {
    const x = L + i * bw + bw * 0.18;
    const h = Math.max((r.n / max) * innerH, 0);
    return `<rect class="bar" data-i="${i}" x="${x}" y="${yOf(r.n)}" width="${bw * 0.64}" height="${h}" rx="3"/>`;
  }).join("");
  const pts = rows.map((r, i) => (L + i * bw + bw / 2) + "," + yOf(r.marks)).join(" ");
  const dots = rows.map((r, i) => `<circle class="dot" cx="${L + i * bw + bw / 2}" cy="${yOf(r.marks)}" r="2.6"/>`).join("");
  const labels = rows.map((r, i) => {
    if (rows.length > 14 && i % 2) return "";
    return `<text class="axis-lbl" x="${L + i * bw + bw / 2}" y="${H - 6}" text-anchor="middle">${r.day.slice(8, 10)}.${r.day.slice(5, 7)}</text>`;
  }).join("");
  svg.innerHTML = grid + bars + `<polyline class="line" points="${pts}"/>` + dots + labels;
  svg.onmousemove = (e) => {
    const hit = e.target.closest("[data-i]");
    svg.querySelectorAll(".bar").forEach((b) => b.classList.toggle("is-hot", hit && b === hit));
    if (!hit) { tip.classList.remove("is-on"); return; }
    const r = rows[Number(hit.dataset.i)];
    const br = box.getBoundingClientRect();
    tip.innerHTML = `<b>${r.day.slice(8, 10)}.${r.day.slice(5, 7)}</b><i>отправлений ${num(r.n, 0)}</i><i>кодов ${num(r.marks, 0)}</i>`;
    tip.style.left = (e.clientX - br.left) + "px";
    tip.style.top = (e.clientY - br.top) + "px";
    tip.classList.add("is-on");
  };
  svg.onmouseleave = () => {
    tip.classList.remove("is-on");
    svg.querySelectorAll(".bar").forEach((b) => b.classList.remove("is-hot"));
  };
}

function fmtSync(raw) {
  if (!raw) return "кабинеты ещё не синхронизированы";
  const d = new Date(raw);
  if (isNaN(d.getTime())) return String(raw);
  const pad = (n) => String(n).padStart(2, "0");
  return "кабинеты: " + pad(d.getDate()) + "." + pad(d.getMonth() + 1) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
}

async function loadOverview() {
  if (!$("dFrom") || !$("dFrom").value) setDashDays(7);
  const params = new URLSearchParams();
  if ($("dClient").value) params.set("client_id", $("dClient").value);
  if ($("dFrom").value) params.set("date_from", $("dFrom").value);
  if ($("dTo").value) params.set("date_to", $("dTo").value);
  const res = await api("/api/overview?" + params.toString());
  $("dQty").textContent = num(res.stock.qty, 0);
  $("dQtySub").textContent = num(res.stock.positions, 0) + " позиций · сейчас";
  $("dVol").innerHTML = num(res.stock.volume, 1) + " <small>л</small>";
  $("dVolSub").textContent = res.stock.aged ? res.stock.aged + " позиций старше 90 дней" : "занято на складе";
  $("dMoney").innerHTML = num(res.stock.incomplete ? null : res.stock.money, 0) + " <small>₽</small>";
  $("dShip").textContent = num(res.ships.n, 0);
  $("dShipSub").textContent = num(res.ships.qty, 0) + " шт · FBS и FBO";
  $("dMarks").textContent = num(res.ships.marks, 0);
  const cover = res.ships.n ? Math.round(100 * (res.ships.n - res.ships.without) / res.ships.n) : 0;
  $("dMarksSub").textContent = cover + "% отправлений с КИЗ";
  $("dIntake").textContent = num(res.intake, 0);
  $("dEmpty").textContent = num(res.ships.without, 0);
  $("dBills").textContent = num(res.invoices.n, 0);
  $("dBillsSub").textContent = res.invoices.n ? num(res.invoices.total, 0) + " ₽ в МойСклад" : "за период нет";
  $("dClients").textContent = num(res.clients, 0);
  $("dUpdated").textContent = fmtSync(res.last_ok);
  dashShare($("dShareMp"), res.by_mp, "marketplace");
  dashShare($("dShareKind"), res.by_kind, "kind");
  renderDashChart(fillDayRange($("dFrom").value, $("dTo").value, res.days));
}

$("dClientQ").onfocus = () => openCombo($("dClientQ"), $("dClientList"), fillDashCombo);
$("dClientQ").oninput = () => {
  fillDashCombo($("dClientQ").value);
  $("dClientList").hidden = false;
  if (!$("dClientQ").value.trim() && $("dClient").value) {
    $("dClient").value = "";
    loadOverview();
  }
};
$("dClientQ").onkeydown = (e) => {
  if (e.key === "Escape") $("dClientList").hidden = true;
  if (e.key === "Enter") {
    e.preventDefault();
    const first = $("dClientList").querySelector(".combo-item[data-id]");
    if (first) pickDashClient(first.dataset.id, first.textContent);
  }
};
$("dClientList").onclick = (e) => {
  const btn = e.target.closest(".combo-item[data-id]");
  if (btn) pickDashClient(btn.dataset.id, btn.textContent);
};
$("dPeriod").onclick = (e) => {
  const btn = e.target.closest("button[data-days]");
  if (!btn) return;
  $("dPeriod").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === btn));
  setDashDays(btn.dataset.days);
  loadOverview();
};
$("dFrom").onchange = $("dTo").onchange = () => {
  $("dPeriod").querySelectorAll("button").forEach((b) => b.classList.remove("active"));
  loadOverview();
};
$("view-home").onclick = (e) => {
  const card = e.target.closest("[data-go]");
  if (card) goView(card.dataset.go);
};

$("syncBtn").onclick = () => $("syncModal").classList.add("on");
$("syncClose").onclick = () => $("syncModal").classList.remove("on");
$("syncModal").onclick = (e) => { if (e.target === $("syncModal")) $("syncModal").classList.remove("on"); };
$("syncRun").onclick = async () => {
  $("syncRun").disabled = true;
  $("syncRun").textContent = "Обновляю…";
  try {
    const res = await api("/api/agents/sync", { method: "POST" });
    syncSummary(res);
    await loadClients();
    if ($("view-home") && $("view-home").classList.contains("active")) loadOverview();
    if ($("view-asm") && $("view-asm").classList.contains("active")) await loadAsm();
  } catch (e) {
    toast(e.message, "bad");
  }
  $("syncRun").disabled = false;
  $("syncRun").textContent = "Обновить клиентов";
};

// приёмка

const companyFields = {name:"cName",legalTitle:"cLegal",legalAddress:"cAddress",kpp:"cKpp",ogrn:"cOgrn",ogrnip:"cOgrnip",phone:"cPhone",email:"cEmail"};
let companyMatches = [];
let companyLookupVersion = 0;
let companyBusy = false;

function fillCompany(company, existing) {
  Object.entries(companyFields).forEach(([key,id]) => {
    $(id).value = company[key] || "";
    $(id).readOnly = !!existing && !!company[key];
    $(id).required = !existing && ["name","legalTitle","legalAddress"].includes(key);
  });
  $("cType").value = company.companyType || ($("cInn").value.length === 12 ? "entrepreneur" : "legal");
  $("cType").disabled = !!existing && !!company.companyType;
  $("cTariff").value = company.tariff_pick == null ? "" : company.tariff_pick;
  $("cSubmit").textContent = existing ? "Подключить контрагента" : "Добавить контрагента";
  $("cSubmit").disabled = !!company.archived;
  $("cKeysHint").textContent = existing ? [company.has_wb ? "Ключ WB уже сохранён." : "", company.has_ozon ? "Ключ Ozon уже сохранён." : "", "Заполненные реквизиты существующей карточки сохраняются."].filter(Boolean).join(" ") : "";
  if (company.archived) say($("cMsg"), "Карточка в архиве. Восстанови её в МойСклад и повтори поиск.", "bad");
}

function showCompanyLookup(result) {
  companyMatches = result.existing || [];
  $("cExistingBox").hidden = !companyMatches.length;
  $("cExisting").innerHTML = '<option value="">Выбери карточку</option>' + companyMatches.map(c => `<option value="${esc(c.id)}">${esc(c.name)}${c.kpp ? " · КПП " + esc(c.kpp) : ""}${c.archived ? " · В архиве" : ""}</option>`).join("");
  say($("cLookupMsg"), [result.source ? "Источник: " + result.source + "." : "", result.notice].filter(Boolean).join(" "));
  if (companyMatches.length === 1) {
    $("cExisting").value = companyMatches[0].id;
    fillCompany(companyMatches[0], true);
  } else if (companyMatches.length > 1) {
    $("cSubmit").disabled = true;
    say($("cMsg"), "Найдено несколько карточек с этим ИНН. Выбери нужную по названию и КПП.", "bad");
  } else if (result.company) {
    fillCompany(result.company, false);
  }
}

$("iNewClient").onclick = () => {
  $("clientForm").reset();
  companyMatches = [];
  companyLookupVersion++;
  $("cExistingBox").hidden = true;
  $("cExisting").innerHTML = "";
  fillCompany({}, false);
  say($("cMsg"), "");
  say($("cLookupMsg"), "");
  $("clientModal").classList.add("on");
  $("cInn").focus();
};
$("cClose").onclick = () => {
  if (companyBusy) return;
  companyLookupVersion++;
  $("clientModal").classList.remove("on");
  $("cWb").value = $("cOzonKey").value = "";
};
$("cInn").oninput = () => {
  companyLookupVersion++;
  companyMatches = [];
  ["cWb","cOzonId","cOzonKey","cAccount","cBic","cBankName","cCorr"].forEach(id => { $(id).value = ""; });
  $("cExisting").innerHTML = "";
  $("cExistingBox").hidden = true;
  fillCompany({}, false);
  say($("cLookupMsg"), "");
  say($("cMsg"), "");
};
$("cExisting").onchange = () => {
  const hit = companyMatches.find(c => c.id === $("cExisting").value);
  say($("cMsg"), "");
  if (hit) fillCompany(hit, true);
  else $("cSubmit").disabled = true;
};
$("cLookup").onclick = async () => {
  const inn = $("cInn").value.trim();
  const version = ++companyLookupVersion;
  $("cLookup").disabled = true;
  say($("cLookupMsg"), "Проверяю ИНН и дубли…");
  try {
    const result = await api("/api/clients/lookup?inn=" + encodeURIComponent(inn));
    if (version === companyLookupVersion) showCompanyLookup(result);
  } catch (err) {
    if (version === companyLookupVersion) say($("cLookupMsg"), err.message, "bad");
  } finally {
    if (!companyBusy) $("cLookup").disabled = false;
  }
};

async function followClientCatalog(id, attempt) {
  if (String($("iClient").value) !== String(id)) return;
  try {
    const res = await api("/api/clients/" + id + "/catalog-status");
    if (res.state === "ready") {
      await loadIntake();
      say($("iClientHint"), res.connected === 0 ? "Контрагент сохранён. Ключи площадок можно добавить этой же кнопкой." : "Контрагент готов. Каталог обновлён.", "ok");
    } else if (res.state === "error") {
      say($("iClientHint"), "Контрагент сохранён. Не удалось загрузить каталог: " + (res.failed || []).join(", ") + ". Повтори кнопкой «Обновить клиентов» в окне кабинетов сверху.", "bad");
    } else if (attempt < 60) {
      setTimeout(() => followClientCatalog(id, attempt + 1), 5000);
    } else {
      say($("iClientHint"), "Контрагент сохранён. Загрузка каталога ещё не подтверждена. Обнови клиентов позже.");
    }
  } catch (err) {
    say($("iClientHint"), "Контрагент сохранён. Проверь загрузку каталога кнопкой «Обновить клиентов» в окне кабинетов сверху.", "bad");
  }
}

$("clientForm").onsubmit = async (event) => {
  event.preventDefault();
  if (companyBusy) return;
  const data = {inn:$("cInn").value.trim(),existing_id:$("cExisting").value,companyType:$("cType").value,
                tariff_pick:$("cTariff").value,wb_token:$("cWb").value,ozon_client_id:$("cOzonId").value,ozon_key:$("cOzonKey").value,
                accountNumber:$("cAccount").value,bic:$("cBic").value,bankName:$("cBankName").value,correspondentAccount:$("cCorr").value};
  Object.entries(companyFields).forEach(([key,id]) => { data[key] = $(id).value; });
  const controls = [...$("clientForm").querySelectorAll("input,textarea,select,button")];
  const disabled = controls.map(c => c.disabled);
  companyBusy = true;
  companyLookupVersion++;
  controls.forEach(c => { c.disabled = true; });
  say($("cMsg"), "Проверяю дубли и ключи, сохраняю контрагента…");
  let saved = null;
  try {
    const res = await api("/api/clients", {method:"POST",body:JSON.stringify(data)});
    if (res.existing) {
      showCompanyLookup({existing:res.existing,source:"МойСклад",notice:"Карточка уже есть. Выбери её и заверши подключение."});
      return;
    }
    saved = res;
    $("clientModal").classList.remove("on");
    $("cWb").value = $("cOzonKey").value = "";
    await loadClients();
    setIntakeClient(res.id,res.name);
    await loadIntake();
    say($("iClientHint"), "Контрагент сохранён и выбран. Каталог загружается…", "ok");
    followClientCatalog(res.id,0);
  } catch (err) {
    say(saved ? $("iClientHint") : $("cMsg"), saved ? "Контрагент сохранён. Обнови список клиентов: " + err.message : err.message, "bad");
  } finally {
    companyBusy = false;
    controls.forEach((c,i) => { c.disabled = disabled[i]; });
    const hit = companyMatches.find(c => c.id === $("cExisting").value);
    if (hit) { $("cType").disabled = !!hit.companyType; $("cSubmit").disabled = !!hit.archived; }
    else if (companyMatches.length > 1) $("cSubmit").disabled = true;
  }
};

async function loadClients() {
  const res = await api("/api/clients");
  state.clients = res.clients;
  fillIntakeCombo();
  fillClientCombo();
  fillShipCombo();
  fillAsmCombo();
  fillDashCombo();
  showIntakeClientHint();
  if (state.clients.length === 1 && !$("iClient").value) {
    setIntakeClient(state.clients[0].id, state.clients[0].name);
  }
}

function intakeMatches(query) {
  const q = (query || "").trim().toLowerCase();
  if (!q) return state.clients;
  return state.clients.filter((c) => c.name.toLowerCase().includes(q) || String(c.id) === q);
}

function fillIntakeCombo(query) {
  const list = $("iClientList");
  if (!list) return;
  const items = intakeMatches(query);
  list.innerHTML = items.map((c) => {
    const on = String(c.id) === String($("iClient").value);
    return `<button type="button" class="combo-item${on ? " is-on" : ""}" data-id="${c.id}">${esc(c.name)}</button>`;
  }).join("") || `<div class="combo-item muted">Нет в панели. Проверь группу «Фулфилмент» и токен кабинета в МойСклад, затем открой кабинеты сверху и нажми «Обновить клиентов».</div>`;
}

function setIntakeClient(id, name) {
  $("iClient").value = id || "";
  $("iClientQ").value = id ? name : "";
  $("iClientList").hidden = true;
  showIntakeClientHint();
}

function showIntakeClientHint() {
  const selected = state.clients.find((c) => String(c.id) === String($("iClient").value));
  const notes = [];
  if (selected && !selected.active_cabinets) notes.push("Нет активного кабинета. Проверь токены в карточке МойСклад и обнови клиентов.");
  if (selected && selected.tariff_pick == null) notes.push("В карточке МойСклад нет ставки сборки. Заполни ₽/шт у каждой позиции.");
  say($("iClientHint"), notes.join(" "), notes.length ? "bad" : "");
}

function resolveIntakeClient() {
  if ($("iClient").value) return $("iClient").value;
  const hits = intakeMatches($("iClientQ").value);
  if (hits.length === 1) {
    setIntakeClient(hits[0].id, hits[0].name);
    return String(hits[0].id);
  }
  return "";
}

function kindOptions(selected) {
  const kinds = state.kinds || [];
  return [`<option value="">—</option>`].concat(
    kinds.map((k) => `<option${k === selected ? " selected" : ""}>${esc(k)}</option>`)
  ).join("");
}

function intakeState(r) {
  if (r.state === "clash") {
    return `<button class="badge clash" data-pick="${r.id}" title="Выбрать нужный товар"><i></i>${esc(r.note)}</button>`;
  }
  return `<span class="badge ${r.state === "warn" ? "warn" : "ok"}"><i></i>${esc(r.state === "warn" ? r.note : "готово")}</span>`;
}

let intakeLoad = 0;
async function loadIntake() {
  const mine = ++intakeLoad;
  const res = await api("/api/intake");
  if (mine !== intakeLoad) return;
  state.kinds = res.kinds;
  const body = $("iTbl").querySelector("tbody");
  const selected = $("iClient").value;
  const rows = selected ? res.rows.filter((r) => String(r.client_id) === selected) : [];
  const miss = rows.filter((r) => (r.note || "").startsWith("нет в кабинетах")).length;
  const clash = rows.filter((r) => r.state === "clash").length;
  $("iCount").textContent = !selected ? "Выбери контрагента" : rows.length
    ? rows.length + " строк · в кабинетах " + (rows.length - miss)
      + (miss ? " · не нашлось " + miss : "")
      + (clash ? " · спорных " + clash : "")
    : "";
  if (!rows.length) {
    body.innerHTML = `<tr><td colspan="10" class="empty">${selected ? "Пусто. Загрузи реестр поставки или вставь штрихкоды сверху." : "Выбери контрагента, чтобы увидеть его позиции."}</td></tr>`;
    $("iRun").disabled = true;
    refreshIntakePick();
    return;
  }
  $("iRun").disabled = !selected || rows.length === clash;
  body.innerHTML = rows.map((r) => `<tr>
    <td class="pick"><input type="checkbox" data-irow="${r.id}" title="Выбрать"></td>
    <td class="client">${esc(r.client)}${r.supply ? `<span class="badge supply" title="Поставка по реестру">№${esc(r.supply)}</span>` : ""}</td>
    <td class="codes">
      <div class="codes-top"><b>${esc(r.article)}</b>${r.marketplace ? `<span class="badge mp">${esc(r.marketplace)}</span>` : ""}</div>
      <span class="codes-bc">${esc(r.barcode)}</span>
      <label class="codes-gtin"><em>GTIN</em><input class="cell slim" data-id="${r.id}" data-field="gtin" value="${esc(r.gtin)}" placeholder="—"></label>
    </td>
    <td class="name">${esc(r.name)}</td>
    <td><select class="cell slim" data-id="${r.id}" data-field="kind">${kindOptions(r.tracking)}</select></td>
    <td class="num"><input class="cell slim num" data-id="${r.id}" data-field="qty" value="${!r.qty ? "" : r.qty}" placeholder="шт"></td>
    <td class="num"><input class="cell slim num" data-id="${r.id}" data-field="liters" value="${r.liters == null ? "" : (r.dims || r.liters)}" placeholder="л или 8x8x120" title="${r.dims ? esc(r.dims) + " см = " + r.liters + " л" : ""}"></td>
    <td class="num"><input class="cell slim num" data-id="${r.id}" data-field="pick_rate" value="${r.pick_rate == null ? "" : r.pick_rate}" placeholder="₽/шт"></td>
    <td>${intakeState(r)}</td>
    <td><button class="link" data-drop="${r.id}" title="Удалить">✕</button></td>
  </tr>`).join("");
  refreshIntakePick();
}

function intakeSelection() {
  return [...$("iTbl").querySelectorAll("input[data-irow]:checked")].map((b) => Number(b.dataset.irow));
}

function refreshIntakePick() {
  const boxes = [...$("iTbl").querySelectorAll("input[data-irow]")];
  const picked = boxes.filter((b) => b.checked);
  boxes.forEach((b) => b.closest("tr").classList.toggle("picked", b.checked));
  const all = $("iAll");
  all.checked = boxes.length > 0 && picked.length === boxes.length;
  all.indeterminate = picked.length > 0 && picked.length < boxes.length;
  all.disabled = boxes.length === 0;
  const btn = $("iDrop");
  btn.disabled = picked.length === 0;
  btn.textContent = picked.length ? "Удалить выбранные · " + picked.length : "Удалить выбранные";
}

$("iAll").onchange = () => {
  const on = $("iAll").checked;
  $("iTbl").querySelectorAll("input[data-irow]").forEach((b) => { b.checked = on; });
  refreshIntakePick();
};

$("iDrop").onclick = async () => {
  const ids = intakeSelection();
  if (!ids.length) return;
  const n = ids.length;
  const n10 = n % 10;
  const n100 = n % 100;
  const word = n10 === 1 && n100 !== 11 ? "позицию" : (n10 >= 2 && n10 <= 4 && (n100 < 12 || n100 > 14) ? "позиции" : "позиций");
  if (!confirm("Удалить " + n + " " + word + " из очереди?")) return;
  $("iDrop").disabled = true;
  try {
    const res = await api("/api/intake/drop", {
      method: "POST",
      body: JSON.stringify({ ids }),
    });
    say($("iRunMsg"), "Удалил " + (res.deleted == null ? ids.length : res.deleted) + ".", "ok");
    loadIntake();
  } catch (err) {
    say($("iRunMsg"), err.message, "bad");
    refreshIntakePick();
  }
};

$("iClientQ").onfocus = () => openCombo($("iClientQ"), $("iClientList"), fillIntakeCombo);
$("iClientQ").oninput = () => {
  // После ручного изменения имени нельзя оставлять ID прежнего клиента.
  $("iClient").value = "";
  $("iRun").disabled = true;
  showIntakeClientHint();
  $("iTbl").querySelector("tbody").innerHTML = `<tr><td colspan="10" class="empty">Выбери контрагента, чтобы увидеть его позиции.</td></tr>`;
  $("iCount").textContent = "Выбери контрагента";
  fillIntakeCombo($("iClientQ").value);
  $("iClientList").hidden = false;
};
$("iClientQ").onkeydown = (e) => {
  if (e.key === "Escape") $("iClientList").hidden = true;
  if (e.key === "Enter") {
    e.preventDefault();
    const items = intakeMatches($("iClientQ").value);
    if (items.length === 1) { setIntakeClient(items[0].id, items[0].name); loadIntake(); }
  }
};
$("iClientList").onclick = (e) => {
  const btn = e.target.closest(".combo-item[data-id]");
  if (btn) { setIntakeClient(btn.dataset.id, btn.textContent); loadIntake(); }
};

$("iTbl").onclick = async (e) => {
  const pick = e.target.closest("button[data-pick]");
  if (pick) { openPick(pick.dataset.pick); return; }
  const btn = e.target.closest("button[data-drop]");
  if (!btn) return;
  await api("/api/intake/" + btn.dataset.drop, { method: "DELETE" });
  loadIntake();
};

// спорная строка: артикул клиента ведёт на несколько карточек, выбирает оператор

async function openPick(rowId) {
  state.pickRow = rowId;
  $("pickList").innerHTML = "";
  say($("pickMsg"), "");
  $("pickModal").classList.add("on");
  try {
    const res = await api("/api/intake/" + rowId + "/candidates");
    if (!res.rows.length) {
      $("pickList").innerHTML = `<div class="empty">Вариантов не нашлось. Открой кабинеты сверху и нажми «Обновить клиентов».</div>`;
      return;
    }
    $("pickSub").textContent = "Один артикул на несколько карточек. Отметь тот товар, который реально приехал.";
    $("pickList").innerHTML = res.rows.map((c) => `<button type="button" class="pick-item" data-bc="${esc(c.barcode)}">
      <span class="pick-main">
        <b>${esc(c.name || c.barcode)}</b>
        <small>${esc(c.barcode)}${c.size ? " · " + esc(c.size) : ""}${c.gtin ? " · GTIN " + esc(c.gtin) : ""}</small>
      </span>
      <span class="badge mp">${esc(c.marketplace || "—")}</span>
    </button>`).join("");
  } catch (err) {
    say($("pickMsg"), err.message, "bad");
  }
}

$("pickClose").onclick = () => $("pickModal").classList.remove("on");
$("pickModal").onclick = (e) => { if (e.target === $("pickModal")) $("pickModal").classList.remove("on"); };

$("pickList").onclick = async (e) => {
  const btn = e.target.closest(".pick-item[data-bc]");
  if (!btn) return;
  say($("pickMsg"), "Сохраняю…");
  try {
    await api("/api/intake/" + state.pickRow + "/resolve", {
      method: "POST",
      body: JSON.stringify({ barcode: btn.dataset.bc }),
    });
    $("pickModal").classList.remove("on");
    loadIntake();
  } catch (err) {
    say($("pickMsg"), err.message, "bad");
  }
};

// поставки по реестрам

$("iSupplies").onclick = async () => {
  $("supModal").classList.add("on");
  const body = $("supTbl").querySelector("tbody");
  body.innerHTML = `<tr><td colspan="11" class="empty">Загружаю…</td></tr>`;
  try {
    const res = await api("/api/supplies");
    body.innerHTML = res.rows.length
      ? res.rows.map((s) => `<tr>
          <td><b>${esc(s.number || "—")}</b></td>
          <td>${esc(s.client)}</td>
          <td>${esc(s.contract || "—")}</td>
          <td>${esc(s.planned_at || "—")}</td>
          <td>${esc(s.carrier || "—")}</td>
          <td>${esc(s.car_plate || "—")}</td>
          <td>${esc(s.places || "—")}</td>
          <td class="num">${s.rows_total}</td>
          <td class="num">${num(s.qty_total, 0)}</td>
          <td class="num">${s.open_rows || "—"}</td>
          <td>${esc(s.author || "—")}</td>
        </tr>`).join("")
      : `<tr><td colspan="11" class="empty">Реестров пока нет.</td></tr>`;
  } catch (err) {
    body.innerHTML = `<tr><td colspan="11" class="empty">${esc(err.message)}</td></tr>`;
  }
};

$("supClose").onclick = () => $("supModal").classList.remove("on");
$("supModal").onclick = (e) => { if (e.target === $("supModal")) $("supModal").classList.remove("on"); };

$("iTbl").onchange = async (e) => {
  if (e.target.closest("input[data-irow]")) {
    refreshIntakePick();
    return;
  }
  const el = e.target.closest("[data-id][data-field]");
  if (!el) return;
  const body = {};
  body[el.dataset.field === "kind" ? "kind" : el.dataset.field] = el.value;
  try {
    await api("/api/intake/" + el.dataset.id, { method: "PATCH", body: JSON.stringify(body) });
    loadIntake();
  } catch (err) {
    say($("iMsg"), err.message, "bad");
  }
};

function intakeSummary(res) {
  const bits = [
    (res.pulled || []).length ? "Каталог: " + res.pulled.join("; ") + "." : "",
    res.added.length ? `Добавил ${res.added.length}.` : "",
    res.found ? `Нашлось в кабинетах: ${res.found}.` : "",
    res.missing ? `Нет в кабинетах: ${res.missing}.` : "",
    (res.updated || []).length ? `Количество записал у ${(res.updated || []).length}.` : "",
    res.skipped.length ? `Уже были в очереди: ${res.skipped.length}.` : "",
    res.added.some((r) => !(r.qty > 0)) ? "Где количество пустое, его можно вписать в таблице или пикнуть сканером. В МойСклад такая строка уйдёт, когда число будет." : "",
  ];
  return bits.filter(Boolean).join(" ");
}

let intakeFile = null;

function syncIntakeAdd() {
  $("iAdd").disabled = !(($("iBarcodes").value || "").trim() || intakeFile);
}

function showIntakeFile(file) {
  intakeFile = file || null;
  const chip = $("iFileChip");
  if (!intakeFile) {
    chip.hidden = true;
    $("iFileName").textContent = "";
    $("iAdd").textContent = "В очередь";
    syncIntakeAdd();
    return;
  }
  $("iFileName").textContent = intakeFile.name;
  chip.hidden = false;
  $("iAdd").textContent = "В очередь · " + intakeFile.name;
  syncIntakeAdd();
}

async function sendIntakeFile(file) {
  const clientId = resolveIntakeClient();
  if (!clientId) { say($("iMsg"), "Выбери контрагента.", "bad"); return; }
  $("iAdd").disabled = true;
  say($("iMsg"), "Сверяю с кабинетами…");
  try {
    const res = await api("/api/intake/file", {
      method: "POST",
      body: JSON.stringify({
        client_id: clientId,
        filename: file.name,
        content: await fileBase64(file),
      }),
    });
    const tail = $("iBarcodes").value.trim() ? " Текст в поле оставил." : "";
    say($("iMsg"), intakeSummary(res) + tail, res.missing ? "" : "ok");
    showIntakeFile(null);
    loadIntake();
  } catch (e) {
    say($("iMsg"), e.message, "bad");
  }
  syncIntakeAdd();
}

$("iAdd").onclick = async () => {
  if (intakeFile) { await sendIntakeFile(intakeFile); return; }
  const clientId = resolveIntakeClient();
  if (!clientId) { say($("iMsg"), "Выбери контрагента.", "bad"); return; }
  if (!$("iBarcodes").value.trim()) { say($("iMsg"), "Вставь штрихкоды или выбери файл.", "bad"); return; }
  $("iAdd").disabled = true;
  say($("iMsg"), "Сверяю с кабинетами…");
  try {
    const res = await api("/api/intake", {
      method: "POST",
      body: JSON.stringify({
        client_id: clientId,
        text: $("iBarcodes").value,
      }),
    });
    say($("iMsg"), intakeSummary(res), res.missing ? "" : "ok");
    $("iBarcodes").value = "";
    loadIntake();
  } catch (e) {
    say($("iMsg"), e.message, "bad");
  }
  syncIntakeAdd();
};

$("iBarcodes").oninput = syncIntakeAdd;

$("iFile").onchange = () => {
  const file = $("iFile").files[0];
  $("iFile").value = "";
  if (file) showIntakeFile(file);
};

$("iFileClear").onclick = () => showIntakeFile(null);

$("iListBox").addEventListener("dragover", (e) => {
  e.preventDefault();
  $("iListBox").classList.add("drag");
});
$("iListBox").addEventListener("dragleave", () => $("iListBox").classList.remove("drag"));
$("iListBox").addEventListener("drop", (e) => {
  e.preventDefault();
  $("iListBox").classList.remove("drag");
  const file = e.dataTransfer.files && e.dataTransfer.files[0];
  if (file) showIntakeFile(file);
});

let intakeScanChain = Promise.resolve();
const intakeScanIssues = [];
$("iScan").onkeydown = (e) => {
  if (e.key !== "Enter") return;
  e.preventDefault();
  const code = $("iScan").value.trim();
  if (!code) return;
  const clientId = resolveIntakeClient();
  if (!clientId) { say($("iScanMsg"), "Выбери контрагента.", "bad"); return; }
  $("iScan").value = "";
  intakeScanChain = intakeScanChain.then(async () => {
  try {
    const res = await api("/api/intake", {
      method: "POST",
      body: JSON.stringify({ client_id: clientId, text: code, count: true, refresh: false }),
    });
    const row = (res.updated || [])[0] || (res.added || [])[0];
    const qty = row && row.qty ? row.qty : "";
    if (!row) throw new Error("Не разобрал штрихкод.");
    say($("iScanMsg"), intakeScanIssues.length ? intakeScanIssues.join("\n") : `${row.barcode}: количество ${qty}`, intakeScanIssues.length ? "bad" : "ok");
    if (String($("iClient").value) === String(clientId)) await loadIntake();
  } catch (err) {
    intakeScanIssues.push(`${code}: ${err.message} Проверь количество перед повторным сканированием.`);
    say($("iScanMsg"), intakeScanIssues.join("\n"), "bad");
  }
  });
};

function fileBase64(file) {
  return file.arrayBuffer().then((buf) => {
    const bytes = new Uint8Array(buf);
    let bin = "";
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  });
}

function registrySummary(res) {
  const s = res.supply || {};
  const head = [
    s.number ? "Поставка №" + s.number : "",
    s.planned_at ? "на " + s.planned_at : "",
    s.carrier ? s.carrier : "",
    s.car_plate ? s.car_plate : "",
  ].filter(Boolean).join(" · ");
  const bits = [
    (res.pulled || []).length ? "Каталог: " + res.pulled.join("; ") + "." : "",
    `Прочитал ${res.added.length} позиций.`,
    res.matched ? `Сошлось с кабинетами: ${res.matched}.` : "",
    res.clashes ? `Спорных, нужно выбрать товар: ${res.clashes}.` : "",
    res.missing ? `Нет в кабинетах: ${res.missing}.` : "",
    (res.updated || []).length ? `Количество записал у ${(res.updated || []).length}.` : "",
    res.skipped.length ? `Уже были в очереди: ${res.skipped.length}.` : "",
    res.added.length && res.added.every((r) => !(r.qty > 0)) ? "Количества в файле не было. Его можно вписать в таблице или пикнуть сканером." : "",
    res.merged ? `Одинаковых строк реестра слито: ${res.merged}.` : "",
    (res.problems || []).join(" "),
  ];
  return [head, bits.filter(Boolean).join(" ")].filter(Boolean).join("\n");
}

$("iRegistry").onchange = async () => {
  const file = $("iRegistry").files[0];
  $("iRegistry").value = "";
  if (!file) return;
  const clientId = resolveIntakeClient();
  if (!clientId) { say($("iRegMsg"), "Выбери контрагента.", "bad"); return; }
  say($("iRegMsg"), "Читаю реестр и сверяю с кабинетами…");
  try {
    const res = await api("/api/intake/registry", {
      method: "POST",
      body: JSON.stringify({
        client_id: clientId,
        filename: file.name,
        content: await fileBase64(file),
      }),
    });
    say($("iRegMsg"), registrySummary(res), res.clashes || res.missing ? "" : "ok");
    loadIntake();
  } catch (e) {
    say($("iRegMsg"), e.message, "bad");
  }
};

$("iRun").onclick = async () => {
  const clientId = resolveIntakeClient();
  if (!clientId) { say($("iRunMsg"), "Выбери контрагента.", "bad"); return; }
  $("iRun").disabled = true;
  say($("iRunMsg"), "Создаю товары в МойСклад…");
  try {
    const res = await api("/api/intake/run", { method: "POST", body: JSON.stringify({ client_id: clientId }) });
    if (!res.ok) { say($("iRunMsg"), res.msg, "bad"); }
    else {
      const orders = (res.orders || []).map((o) => `${o.client}: заказ поставщика ${o.number}`).join("\n");
      const bad = (res.skipped || []).map((s) => `${s.barcode}: ${s.note}`).join("\n");
      say($("iRunMsg"), [`Создано товаров: ${res.done.length}.`, orders, bad && "Не прошли:\n" + bad].filter(Boolean).join("\n"), bad ? "" : "ok");
    }
  } catch (e) {
    say($("iRunMsg"), e.message, "bad");
  }
  await loadIntake();
};

// учёт

function stockQuery() {
  const params = new URLSearchParams();
  if ($("sClient").value) params.set("client_id", $("sClient").value);
  if ($("sQuery").value.trim()) params.set("q", $("sQuery").value.trim());
  const mark = document.querySelector("#sMark button.active");
  if (mark && mark.dataset.mark) params.set("marked", mark.dataset.mark);
  if ($("sTo").value) params.set("date_to", $("sTo").value);
  return params.toString();
}

function lastCompletedSunday() {
  const d = new Date();
  d.setDate(d.getDate() - (d.getDay() || 7));
  return d;
}

let stockDateKey = "";
function validStockDate(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && value <= isoDay(new Date()) && $("sTo").validity.valid;
}
function restoreStockDate(login) {
  stockDateKey = "ff-account-end:" + login;
  let saved = "";
  try { saved = localStorage.getItem(stockDateKey) || ""; } catch (_) {}
  $("sTo").value = saved || isoDay(lastCompletedSunday());
  if (!validStockDate($("sTo").value)) $("sTo").value = isoDay(lastCompletedSunday());
}

function clientMatches(query) {
  const q = (query || "").trim().toLowerCase();
  const rows = [{ id: "", name: "Все контрагенты" }].concat(state.clients);
  if (!q) return rows;
  return rows.filter((c) => c.name.toLowerCase().includes(q) || String(c.id) === q);
}

function fillClientCombo(query) {
  const list = $("sClientList");
  if (!list) return;
  const items = clientMatches(query);
  list.innerHTML = items.map((c) => {
    const on = String(c.id) === String($("sClient").value);
    return `<button type="button" class="combo-item${c.id === "" ? " muted" : ""}${on ? " is-on" : ""}" data-id="${c.id}">${esc(c.name)}</button>`;
  }).join("") || `<div class="combo-item muted">Никого не нашлось</div>`;
}

function pickClient(id, name) {
  $("sClient").value = id || "";
  $("sClientQ").value = id ? name : "";
  $("sClientList").hidden = true;
  loadLots();
}

function updateStockScroll() {
  const el = $("sTableScroll");
  const remaining = el.scrollWidth - el.clientWidth;
  $("sTableNav").hidden = !el.clientWidth || remaining < 2;
  $("sScrollLeft").disabled = el.scrollLeft < 2;
  $("sScrollRight").disabled = el.scrollLeft >= remaining - 2;
}
$("sTableScroll").addEventListener("scroll", updateStockScroll, { passive: true });
$("sScrollLeft").onclick = () => $("sTableScroll").scrollBy({ left: -Math.max(240, $("sTableScroll").clientWidth - 470), behavior: "smooth" });
$("sScrollRight").onclick = () => $("sTableScroll").scrollBy({ left: Math.max(240, $("sTableScroll").clientWidth - 470), behavior: "smooth" });
new ResizeObserver(updateStockScroll).observe($("sTableScroll"));
new ResizeObserver(() => {
  document.documentElement.style.setProperty("--stock-dock-height", Math.ceil($("appDock").getBoundingClientRect().height) + "px");
}).observe($("appDock"));

let lotsLoad = 0;
let invoicePreviewLoad = 0;
async function loadLots() {
  const mine = ++lotsLoad;
  ++invoicePreviewLoad;
  state.invoiceRequest = null;
  $("modal").classList.remove("on");
  state.picked.clear();
  state.lots = [];
  state.stockDateTo = "";
  refreshPick();
  const dateTo = $("sTo").value;
  if (!validStockDate(dateTo)) {
    say($("sMsg"), "Укажи дату окончания расчёта. Начисления по сегодняшний день автоматически не выбираются.", "bad");
    $("sTbl").querySelector("tbody").innerHTML = `<tr><td colspan="13" class="empty">Укажи дату расчёта.</td></tr>`;
    ["kPos","kQty","kVol","kLiterDays","kMoney"].forEach((id) => $(id).textContent = "—");
    return;
  }
  try { if (stockDateKey) localStorage.setItem(stockDateKey, dateTo); } catch (_) {}
  $("sTbl").querySelector("tbody").innerHTML = `<tr><td colspan="13" class="empty">Загружаю…</td></tr>`;
  let res;
  try { res = await api("/api/lots?" + stockQuery()); }
  catch (e) {
    if (mine === lotsLoad) {
      say($("sMsg"), e.message, "bad");
      $("sTbl").querySelector("tbody").innerHTML = `<tr><td colspan="13" class="empty">Расчёт не получен. Проверь дату и повтори.</td></tr>`;
      ["kPos","kQty","kVol","kLiterDays","kMoney"].forEach((id) => $(id).textContent = "—");
    }
    return;
  }
  if (mine !== lotsLoad) return;
  state.stockSyncError = res.sync_error || "";
  state.stockClientErrors = res.client_errors || {};
  state.lots = res.rows;
  state.stockDateTo = dateTo;
  renderLedgerSync(res);
  say($("sMsg"), res.sync_error ? "Обновление учёта не завершено: " + res.sync_error : "", res.sync_error ? "bad" : "");
  state.picked.clear();
  $("kPos").textContent = num(res.totals.positions, 0);
  $("kQty").textContent = num(res.totals.qty, 0);
  $("kVol").innerHTML = num(res.totals.volume, 1) + ' <small>л</small>';
  $("kLiterDays").textContent = num(res.totals.liter_days, 0);
  $("kMoney").innerHTML = (res.totals.incomplete ? "—" : num(res.totals.money, 2)) + ' <small>₽</small>';
  $("kMoney").title = res.totals.incomplete ? "Не хватает данных для расчёта: " + res.totals.incomplete + " позиций" : "";
  $("kAged").textContent = res.totals.aged ? res.totals.aged + " позиций лежат больше 90 дней" : "";
  const body = $("sTbl").querySelector("tbody");
  if (!res.rows.length) {
    body.innerHTML = `<tr><td colspan="13" class="empty">Ничего не нашлось.</td></tr>`;
  } else {
    body.innerHTML = res.rows.map((r) => {
      const edit = r.edit_lot_id ? `data-product-lot="${r.edit_lot_id}"` : `data-ledger-details="${r.id}"`;
      const barcodes = r.barcodes || [r.barcode];
      const pencil = r.edit_lot_id
        ? `<button type="button" class="stock-edit" data-product-lot="${r.edit_lot_id}" title="Изменить литраж и стоимость сборки" aria-label="Изменить литраж и стоимость сборки"><span aria-hidden="true">✎</span></button>`
        : `<button type="button" class="stock-edit" data-ledger-details="${r.id}" title="Выбрать карточку в документах" aria-label="Выбрать карточку в документах"><span aria-hidden="true">✎</span></button>`;
      return `<tr data-stock-row="${r.id}" aria-expanded="false">
      <td class="pick"><input type="checkbox" data-lot="${r.id}"></td>
      <td class="client">${esc(r.client)}</td>
      <td class="codes"><b>${esc(r.article)}</b><span title="${esc(r.barcode)}">ШК ${esc(barcodes[0] || "")}${barcodes.length > 1 ? ` · ещё ${barcodes.length - 1}` : ""}</span>${r.gtin ? `<span>GTIN ${esc(r.gtin)}</span>` : ""}</td>
      <td class="name">${esc(r.name)} ${pencil}<br><button type="button" class="stock-docs" data-ledger-details="${r.id}" aria-expanded="false">Документы (${(r.details || []).length})</button></td>
      <td class="num">${r.storage_enabled === false ? '<span class="muted" title="Хранение не начисляется, литраж необязателен">Не требуется</span>' : `<button type="button" class="stock-edit${!r.mixed_liters && !(r.liters > 0) ? " missing" : ""}" ${edit} data-focus="liters" title="Изменить литраж">${r.mixed_liters ? "Разный" : r.liters > 0 ? num(r.liters, 3) : "Указать"}</button>`}</td><td class="num"><button type="button" class="stock-edit${r.pick_rate_known ? "" : " missing"}" ${edit} data-focus="pick_rate" title="Изменить стоимость сборки">${r.mixed_pick_rates ? "Разные ставки" : r.pick_rate_known ? num(r.pick_rate) : "Указать"}</button></td>
      <td class="num">${num(r.qty_in, 0)}</td><td class="num">${num(r.pick_qty, 0)}</td>
      <td class="num">${num(r.qty, 0)}</td>
      <td class="num ${r.days > 90 ? "aged" : ""}">${r.days_min !== r.days ? `${r.days_min}–${r.days}` : r.days}</td>
      <td class="num" title="${esc(r.bill_from)} — ${esc(r.bill_to)}">${num(r.storage)}</td><td class="num">${num(r.pick)}</td>
      <td class="num money" title="${esc((r.billing_errors || []).join("; "))}">${(r.billing_errors || []).length ? "нужны данные" : num(r.total)}</td>
    </tr>`; }).join("");
  }
  $("sAll").checked = false;
  refreshPick();
}

function stockChoice() {
  const picked = state.lots.filter((r) => state.picked.has(r.id));
  return picked.length ? picked : state.lots.slice();
}

function stockLotIds() {
  return [...new Set(stockChoice().flatMap((r) => r.lot_ids || [r.id]))];
}

function toggleLedgerDetails(id) {
  const row = state.lots.find((r) => r.id === id);
  if (!row) return;
  const main = $("sTbl").querySelector(`tr[data-stock-row="${id}"]`);
  const existing = $("sTbl").querySelector(`tr[data-stock-details="${id}"]`);
  const open = !existing;
  main.classList.toggle("is-open", open);
  main.setAttribute("aria-expanded", String(open));
  main.querySelectorAll("[data-ledger-details]").forEach((b) => b.setAttribute("aria-expanded", String(open)));
  if (existing) { existing.remove(); return; }
  const html = `<tr class="stock-detail-row" data-stock-details="${id}"><td colspan="13"><div class="stock-detail-note">Хранение начисляется владельцу Приёмки. Сборка — владельцу Отгрузки. Ниже исходные документы этого артикула.</div><table class="ledger-detail-table"><thead><tr><th>Документ</th><th>Дата</th><th>Принято, шт</th><th>Выбыло из партии, шт</th><th>Отгружено к оплате, шт</th><th>Дни к оплате</th><th>Хранение, ₽</th><th>Сборка, ₽</th><th>Карточка товара</th></tr></thead><tbody>${(row.details || []).map((r) => `<tr><td>${esc(r.source_document)}</td><td>${esc(r.accepted || r.received)}</td><td>${num(r.qty_in,0)}</td><td>${r.kind === "assembly" ? "—" : num(r.shipped,0)}</td><td>${r.kind === "receipt" ? "—" : num(r.pick_qty,0)}</td><td>${r.bill_days}</td><td>${num(r.storage)}</td><td>${num(r.pick)}</td><td><button type="button" class="stock-edit" data-product-lot="${r.id}">Литраж и сборка</button></td></tr>`).join("")}</tbody></table></td></tr>`;
  main.insertAdjacentHTML("afterend", html);
}

function refreshPick() {
  const explicit = state.picked.size > 0;
  const selected = stockChoice();
  const sum = selected.reduce((a, r) => a + (Number(r.total) || 0), 0);
  $("sSel").textContent = !selected.length
    ? "Нет позиций"
    : explicit
      ? `Выбрано ${selected.length} позиций на ${num(sum)} ₽`
      : `Все позиции, ${selected.length} на ${num(sum)} ₽`;
  const oneClient = new Set(selected.map((r) => r.client_id)).size === 1;
  const incomplete = selected.some((r) => (r.billing_errors || []).length);
  const syncError = oneClient ? (state.stockClientErrors?.[selected[0].client_id] ?? state.stockSyncError) : state.stockSyncError;
  const ready = selected.length > 0 && oneClient && !incomplete && !syncError && validStockDate($("sTo").value) && state.stockDateTo === $("sTo").value;
  $("sBill").disabled = !ready || sum <= 0;
  $("sBill").title = !oneClient ? "Выбери одного контрагента" : incomplete ? "Заполни литраж и стоимость сборки выделенных товаров" : sum <= 0 ? "По выбранным товарам всё уже выставлено" : "";
  $("sReport").disabled = !ready;
  const missing = selected.filter(r => (r.billing_errors || []).length)
    .map(r => `${r.article || r.name}: ${r.billing_errors.join(", ")}`);
  const reasons = [syncError ? "Учёт не сверён: " + syncError : "",
    missing.length ? "Заполни данные товаров: " + missing.join("; ") : ""].filter(Boolean);
  if (reasons.length) {
    $("sBill").title = reasons.join(". ");
    say($("sMsg"), "Счёт недоступен. " + reasons.join(". "), "bad");
  } else {
    say($("sMsg"), "", "");
  }
}

$("sTbl").onclick = (e) => {
  const edit = e.target.closest("button[data-product-lot]");
  if (edit) { openStockProduct(Number(edit.dataset.productLot), edit.dataset.focus); return; }
  const details = e.target.closest("button[data-ledger-details]");
  if (details) { toggleLedgerDetails(Number(details.dataset.ledgerDetails)); return; }
  const box = e.target.closest("input[data-lot]");
  if (box) {
    const id = Number(box.dataset.lot);
    if (box.checked) state.picked.add(id); else state.picked.delete(id);
    refreshPick();
    return;
  }
  if (e.target.closest("button, a, input, label, .stock-detail-row")) return;
  const row = e.target.closest("tr[data-stock-row]");
  if (!row) return;
  toggleLedgerDetails(Number(row.dataset.stockRow));
};

let stockProduct = null;
let stockProductLoad = 0;
let stockProductSaving = false;
let cancelProductWait = null;
async function openStockProduct(lotId, focus) {
  if (stockProductSaving) return;
  const mine = ++stockProductLoad;
  stockProduct = null;
  $("pModal").classList.add("on");
  $("pTitle").textContent = "Данные товара";
  $("pInfo").textContent = "Загружаю карточку МойСклад…";
  $("pLiters").value = "";
  $("pRate").value = "";
  $("pLiters").disabled = $("pRate").disabled = $("pSave").disabled = true;
  say($("pMsg"), "");
  try {
    const p = await api(`/api/lots/${lotId}/product`);
    if (mine !== stockProductLoad) return;
    stockProduct = { lotId, ...p };
    $("pTitle").textContent = p.name;
    $("pInfo").textContent = [p.article, p.archived ? "Архивная карточка" : "", ...p.clients].filter(Boolean).join(" · ");
    $("pLiters").value = p.liters == null || p.liters <= 0 ? "" : String(p.liters).replace(".", ",");
    $("pRate").value = p.pick_rate == null ? "" : String(p.pick_rate).replace(".", ",");
    $("pLiters").disabled = $("pRate").disabled = $("pSave").disabled = false;
    $(focus === "pick_rate" ? "pRate" : "pLiters").focus();
  } catch (e) {
    if (mine === stockProductLoad) say($("pMsg"), e.message, "bad");
  }
}

function closeStockProduct() {
  if (cancelProductWait) cancelProductWait();
  if (stockProductSaving) return;
  ++stockProductLoad;
  stockProduct = null;
  $("pModal").classList.remove("on");
}
$("pClose").onclick = closeStockProduct;
$("pModal").onclick = (e) => { if (e.target === $("pModal")) closeStockProduct(); };
$("pModal").onkeydown = (e) => { if (e.key === "Escape") closeStockProduct(); };
$("pForm").onsubmit = async (e) => {
  e.preventDefault();
  if (!stockProduct || stockProductSaving) return;
  const p = stockProduct;
  const data = { revision: p.revision, liters: $("pLiters").value.trim(), pick_rate: $("pRate").value.trim() };
  stockProductSaving = true;
  $("pLiters").disabled = $("pRate").disabled = $("pSave").disabled = $("pClose").disabled = true;
  say($("pMsg"), "Сохраняю в МойСклад и пересчитываю учёт…");
  let saved = false;
  try {
    let res;
    while (!res) {
      try {
        res = await api(`/api/lots/${p.lotId}/product`, { method: "POST", body: JSON.stringify(data) });
      } catch (err) {
        if (err.status !== 423 || err.code !== "product_save_busy") throw err;
        say($("pMsg"), "Идёт другая операция. Оставь окно открытым, данные сохранятся автоматически.");
        $("pClose").disabled = false;
        const retry = await new Promise(resolve => {
          const timer = setTimeout(() => resolve(true), 3000);
          cancelProductWait = () => { clearTimeout(timer); resolve(false); };
        });
        cancelProductWait = null;
        $("pClose").disabled = true;
        if (!retry) {
          stockProductSaving = false;
          closeStockProduct();
          return;
        }
        say($("pMsg"), "Сохраняю в МойСклад…");
      }
    }
    saved = true;
    stockProduct = { lotId: p.lotId, ...res.product };
    if (res.synced) {
      ++stockProductLoad;
      stockProduct = null;
      $("pModal").classList.remove("on");
      await loadLots();
      if (!$("sMsg").textContent) say($("sMsg"), "Сохранено. Расчёт обновлён." + (!$("sBill").disabled ? " Можно сформировать счёт." : ""), "ok");
    } else {
      say($("pMsg"), res.msg, "warn");
      await loadLots();
    }
  } catch (err) {
    say($("pMsg"), saved ? "Данные сохранены. Таблица не обновилась: " + err.message : err.message, "bad");
  } finally {
    stockProductSaving = false;
    $("pLiters").disabled = $("pRate").disabled = $("pSave").disabled = $("pClose").disabled = false;
  }
};

$("sAccept").onclick = async () => {
  $("sAccept").disabled = true;
  say($("sMsg"), "Синхронизирую товары, приёмки и отгрузки МойСклад…");
  try {
    const res = await api("/api/lots/accept", { method: "POST" });
    if (!res.ok) { say($("sMsg"), res.msg, "bad"); return; }
    await loadClients();
    await loadLots();
    if (!res.partial) say($("sMsg"), `Обновлено: ${res.products} товаров, ${res.receipts} приёмок, ${res.demands} отгрузок.`, "ok");
  } catch (e) {
    say($("sMsg"), e.message, "bad");
  } finally {
    $("sAccept").disabled = false;
  }
};

$("sAll").onclick = () => {
  const on = $("sAll").checked;
  state.picked.clear();
  $("sTbl").querySelectorAll("input[data-lot]").forEach((b) => {
    b.checked = on;
    if (on) state.picked.add(Number(b.dataset.lot));
  });
  refreshPick();
};

$("sClientQ").onfocus = () => openCombo($("sClientQ"), $("sClientList"), fillClientCombo);
$("sClientQ").oninput = () => {
  fillClientCombo($("sClientQ").value);
  $("sClientList").hidden = false;
  if (!$("sClientQ").value.trim() && $("sClient").value) {
    $("sClient").value = "";
    loadLots();
  }
};
$("sClientQ").onkeydown = (e) => {
  if (e.key === "Escape") $("sClientList").hidden = true;
  if (e.key === "Enter") {
    e.preventDefault();
    const first = $("sClientList").querySelector(".combo-item[data-id]");
    if (first) pickClient(first.dataset.id, first.textContent);
  }
};
$("sClientList").onclick = (e) => {
  const btn = e.target.closest(".combo-item[data-id]");
  if (!btn) return;
  pickClient(btn.dataset.id, btn.textContent);
};
document.addEventListener("click", (e) => {
  if ($("iClientBox") && !$("iClientBox").contains(e.target)) $("iClientList").hidden = true;
  if (!$("sClientBox").contains(e.target)) $("sClientList").hidden = true;
  if ($("aClientBox") && !$("aClientBox").contains(e.target)) {
    $("aClientList").hidden = true;
    const id = $("aClient").value;
    const picked = id ? state.clients.find((c) => String(c.id) === String(id)) : null;
    $("aClientQ").value = picked ? picked.name : "";
  }
  if ($("shClientBox") && !$("shClientBox").contains(e.target)) $("shClientList").hidden = true;
  if ($("dClientBox") && !$("dClientBox").contains(e.target)) $("dClientList").hidden = true;
});
$("sMark").onclick = (e) => {
  const btn = e.target.closest("button[data-mark]");
  if (!btn) return;
  $("sMark").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === btn));
  loadLots();
};
let timer = null;
$("sQuery").oninput = () => { clearTimeout(timer); timer = setTimeout(loadLots, 250); };
$("sTo").max = isoDay(new Date());
$("sTo").onchange = () => loadLots();
$("sTo").oninput = () => {
  if ($("sTo").value !== state.stockDateTo) {
    ++invoicePreviewLoad;
    state.invoiceRequest = null;
    $("modal").classList.remove("on");
  }
  refreshPick();
};
$("sWeek").onclick = () => { $("sTo").value = isoDay(lastCompletedSunday()); loadLots(); };
$("sExport").onclick = () => { window.location = "/api/export.xlsx?" + stockQuery(); };
$("sCal").onclick = () => openCalendar();
$("sBills").onclick = () => openBills();
$("sReport").onclick = async () => {
  $("sReport").disabled = true;
  try {
    await downloadXlsx("/api/lots/report.xlsx", stockLotIds(), "остаток.xlsx", "Отчёт для клиента скачан.", $("sMsg"), { date_to: $("sTo").value });
  } catch (e) {
    say($("sMsg"), e.message, "bad");
  }
  refreshPick();
};

// счёт

function ruDay(iso) {
  const t = String(iso || "").slice(0, 10);
  return t.length === 10 ? t.slice(8, 10) + "." + t.slice(5, 7) + "." + t.slice(0, 4) : "";
}

$("sBill").onclick = async () => {
  if (!validStockDate($("sTo").value) || state.stockDateTo !== $("sTo").value) {
    say($("sMsg"), "Выбери дату и дождись обновления расчёта.", "bad");
    return;
  }
  const mine = ++invoicePreviewLoad;
  $("sBill").disabled = true;
  try {
    const request = { lot_ids: stockLotIds(), date_to: $("sTo").value };
    const res = await api("/api/invoice/preview", {
      method: "POST",
      body: JSON.stringify(request),
    });
    if (mine !== invoicePreviewLoad) return;
    state.invoiceRequest = { ...request, revision: res.revision };
    $("mTitle").textContent = "Счёт: " + res.client;
    $("mPeriod").textContent = "Услуги за " + ruDay(res.period_from) + " — " + ruDay(res.period_to) + " · литро-суток " + num(res.liter_days, 1);
    $("mLines").innerHTML = res.lines.map((l) => `<div class="inv-line"><span>${esc(l.name)}</span><b>${num(l.sum)} ₽</b></div>`).join("");
    $("mTotal").textContent = num(res.total) + " ₽";
    say($("mMsg"), res.total > 0 ? "" : "По выбранным позициям всё уже выставлено.", res.total > 0 ? "" : "bad");
    $("mOk").disabled = res.total <= 0;
    $("modal").classList.add("on");
  } catch (e) {
    if (mine !== invoicePreviewLoad) return;
    say($("mMsg"), e.message, "bad");
    $("mPeriod").textContent = "";
    $("mLines").innerHTML = "";
    $("mTotal").textContent = "—";
    $("mOk").disabled = true;
    $("modal").classList.add("on");
  }
  finally { if (mine === invoicePreviewLoad) refreshPick(); }
};

$("mCancel").onclick = () => $("modal").classList.remove("on");
$("mOk").onclick = async () => {
  if (!state.invoiceRequest) return;
  if (state.invoiceRequest.date_to !== $("sTo").value || !validStockDate(state.invoiceRequest.date_to)) {
    state.invoiceRequest = null;
    $("modal").classList.remove("on");
    say($("sMsg"), "Дата изменилась. Открой предпросмотр счёта заново.", "bad");
    return;
  }
  $("mOk").disabled = true;
  let created = null;
  try {
    const res = await api("/api/invoice", {
      method: "POST",
      body: JSON.stringify(state.invoiceRequest),
    });
    created = res;
    $("modal").classList.remove("on");
    say($("iRunMsg"), "");
    await downloadInvoice(res.id);
    await loadLots();
    say($("sMsg"), "Счёт " + (res.number || "") + " за " + ruDay(res.period_from) + " — " + ruDay(res.period_to) + " на " + num(res.total) + " ₽ создан в МойСклад. Excel скачан.", "ok");
    openBills();
  } catch (e) {
    if (created) {
      say($("sMsg"), "Счёт " + (created.number || "") + " уже создан. " + e.message + ". Скачать его повторно можно в разделе «Счета».", "bad");
      loadLots().catch(() => {});
      openBills();
    } else {
      say($("mMsg"), e.message, "bad");
    }
  }
  $("mOk").disabled = false;
};

function isoDay(d) {
  const x = d || new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return x.getFullYear() + "-" + pad(x.getMonth() + 1) + "-" + pad(x.getDate());
}

function setShipDays(days) {
  const to = new Date();
  const from = new Date();
  if (Number(days) > 0) from.setDate(from.getDate() - Number(days) + 1);
  $("shFrom").value = isoDay(from);
  $("shTo").value = isoDay(to);
}

function fillShipCombo(query) {
  const list = $("shClientList");
  if (!list) return;
  const items = clientMatches(query);
  list.innerHTML = items.map((c) => {
    const on = String(c.id) === String($("shClient").value);
    return `<button type="button" class="combo-item${c.id === "" ? " muted" : ""}${on ? " is-on" : ""}" data-id="${c.id}">${esc(c.name)}</button>`;
  }).join("") || `<div class="combo-item muted">Никого не нашлось</div>`;
}

function pickShipClient(id, name) {
  $("shClient").value = id || "";
  $("shClientQ").value = id ? name : "";
  $("shClientList").hidden = true;
  loadShips();
}

function shipQuery() {
  if (!$("shFrom").value) setShipDays(0);
  const params = new URLSearchParams();
  if ($("shClient").value) params.set("client_id", $("shClient").value);
  if ($("shQuery").value.trim()) params.set("q", $("shQuery").value.trim());
  const mp = document.querySelector("#shMp button.active");
  const kind = document.querySelector("#shKind button.active");
  const mark = document.querySelector("#shMark button.active");
  if (mp && mp.dataset.mp) params.set("mp", mp.dataset.mp);
  if (kind && kind.dataset.kind) params.set("kind", kind.dataset.kind);
  if (mark && mark.dataset.mark) params.set("marked", mark.dataset.mark);
  if ($("shFrom").value) params.set("date_from", $("shFrom").value);
  if ($("shTo").value) params.set("date_to", $("shTo").value);
  return params.toString();
}

function refreshShipPick() {
  const n = state.pickedShip.size;
  const marks = state.ships.filter((r) => state.pickedShip.has(r.id)).reduce((a, r) => a + (r.marks || 0), 0);
  $("shSel").textContent = n ? `Выбрано ${n} отправлений, кодов ${num(marks, 0)}` : "Ничего не выбрано";
  const withMs = state.ships.filter((r) => state.pickedShip.has(r.id) && r.ms_url).length;
  $("shMs").disabled = withMs === 0;
}

let shipsLoad = 0;
async function loadShips() {
  const mine = ++shipsLoad;
  state.pickedShip.clear();
  state.ships = [];
  refreshShipPick();
  $("shTbl").querySelector("tbody").innerHTML = `<tr><td colspan="12" class="empty">Загружаю…</td></tr>`;
  tintMp("view-ships", "shMp");
  let res;
  try { res = await api("/api/shipments?" + shipQuery()); }
  catch (e) { if (mine === shipsLoad) say($("shMsg"), e.message, "bad"); return; }
  if (mine !== shipsLoad) return;
  state.ships = res.rows;
  state.pickedShip.clear();
  $("kShip").textContent = num(res.totals.positions, 0);
  $("kShipQty").textContent = num(res.totals.qty, 0);
  $("kShipMarks").innerHTML = num(res.totals.marks, 0);
  $("kShipEmpty").textContent = num(res.totals.without, 0);
  const body = $("shTbl").querySelector("tbody");
  if (!res.rows.length) {
    body.innerHTML = `<tr><td colspan="12" class="empty">Нет отправлений за период. Нажми «Обновить отгрузки».</td></tr>`;
  } else {
    body.innerHTML = res.rows.map((r) => `<tr>
      <td class="pick"><input type="checkbox" data-ship="${r.id}"></td>
      <td class="client">${esc(r.client)}</td>
      <td><span class="badge mp">${esc(r.marketplace)}</span></td>
      <td>${esc((r.kind || "").toUpperCase())}</td>
      <td class="code">${esc(r.ext_id)}</td>
      <td>${r.ms_url ? `<a class="ms-link" href="${esc(r.ms_url)}" target="_blank" rel="noopener">печать</a>` : `<span class="mute">${esc(r.ms_issue || "—")}</span>`}</td>
      <td>${esc(r.shipped)}</td>
      <td>${esc(r.status)}</td>
      <td class="code">${esc(r.article)}</td>
      <td class="name">${esc(r.name)}</td>
      <td class="num">${num(r.qty, 0)}</td>
      <td class="num">${r.marks ? `<span class="badge ok"><i></i>${r.marks}</span>` : `<span class="badge warn"><i></i>0</span>`}</td>
    </tr>`).join("");
  }
  $("shAll").checked = false;
  refreshShipPick();
}

$("shClientQ").onfocus = () => openCombo($("shClientQ"), $("shClientList"), fillShipCombo);
$("shClientQ").oninput = () => {
  fillShipCombo($("shClientQ").value);
  $("shClientList").hidden = false;
  if (!$("shClientQ").value.trim() && $("shClient").value) {
    $("shClient").value = "";
    loadShips();
  }
};
$("shClientQ").onkeydown = (e) => {
  if (e.key === "Escape") $("shClientList").hidden = true;
  if (e.key === "Enter") {
    e.preventDefault();
    const first = $("shClientList").querySelector(".combo-item[data-id]");
    if (first) pickShipClient(first.dataset.id, first.textContent);
  }
};
$("shClientList").onclick = (e) => {
  const btn = e.target.closest(".combo-item[data-id]");
  if (!btn) return;
  pickShipClient(btn.dataset.id, btn.textContent);
};
["shMp", "shKind", "shMark"].forEach((id) => {
  $(id).onclick = (e) => {
    const btn = e.target.closest("button");
    if (!btn) return;
    $(id).querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === btn));
    loadShips();
  };
});
$("shPeriod").onclick = (e) => {
  const btn = e.target.closest("button[data-days]");
  if (!btn) return;
  $("shPeriod").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === btn));
  setShipDays(btn.dataset.days);
  loadShips();
};
$("shFrom").onchange = $("shTo").onchange = () => {
  $("shPeriod").querySelectorAll("button").forEach((b) => b.classList.remove("active"));
  loadShips();
};
let shipTimer = null;
$("shQuery").oninput = () => { clearTimeout(shipTimer); shipTimer = setTimeout(loadShips, 250); };
$("shTbl").onclick = (e) => {
  const box = e.target.closest("input[data-ship]");
  if (!box) return;
  const id = Number(box.dataset.ship);
  if (box.checked) state.pickedShip.add(id); else state.pickedShip.delete(id);
  refreshShipPick();
};
$("shAll").onclick = () => {
  const on = $("shAll").checked;
  state.pickedShip.clear();
  $("shTbl").querySelectorAll("input[data-ship]").forEach((b) => {
    b.checked = on;
    if (on) state.pickedShip.add(Number(b.dataset.ship));
  });
  refreshShipPick();
};
$("shSync").onclick = async () => {
  $("shSync").disabled = true;
  $("shSync").textContent = "Забираю из кабинетов…";
  say($("shMsg"), "Тяну FBS и FBO за выбранный период.");
  try {
    const from = $("shFrom").value ? new Date($("shFrom").value) : new Date();
    const days = Math.max(1, Math.round((Date.now() - from.getTime()) / 86400000) + 1);
    const res = await api("/api/shipments/sync", { method: "POST", body: JSON.stringify({ days, client_id: $("shClient").value || "" }) });
    shipSummary(res);
    await loadShips();
  } catch (e) {
    say($("shMsg"), e.message, "bad");
  }
  $("shSync").disabled = false;
  $("shSync").textContent = "Обновить отгрузки";
};
// сборка

function fillAsmCombo(query) {
  const list = $("aClientList");
  if (!list) return;
  list.innerHTML = clientMatches(query).map((c) => {
    const on = String(c.id) === String($("aClient").value);
    return `<button type="button" class="combo-item${c.id === "" ? " muted" : ""}${on ? " is-on" : ""}" data-id="${c.id}">${esc(c.name)}</button>`;
  }).join("") || `<div class="combo-item muted">Никого не нашлось</div>`;
}

function pickAsmClient(id, name) {
  $("aClient").value = id || "";
  $("aClientQ").value = id ? name : "";
  $("aClientList").hidden = true;
  loadAsm();
}

function localStamp(d) {
  const p = (n) => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + "T" + p(d.getHours()) + ":" + p(d.getMinutes());
}

// Смены склада: утро до 14:00, вечер после. Границу подсказал Сергей — отгрузка
// уходит дважды в день, и заказы делят по времени поступления.
function setShift(kind) {
  const now = new Date();
  const day = (h, m) => {
    const d = new Date(now);
    d.setHours(h, m, 0, 0);
    return localStamp(d);
  };
  if (kind === "today") { $("aSince").value = day(0, 0); $("aUntil").value = day(23, 59); return; }
  if (kind === "morning") { $("aSince").value = day(0, 0); $("aUntil").value = day(14, 0); return; }
  if (kind === "evening") { $("aSince").value = day(14, 0); $("aUntil").value = day(23, 59); }
}

function tintMp(viewId, navId) {
  const mp = ((document.querySelector("#" + navId + " button.active") || {}).dataset || {}).mp || "";
  $(viewId).classList.toggle("theme-all", mp === "");
  $(viewId).classList.toggle("theme-ozon", mp === "ozon");
  $(viewId).classList.toggle("theme-wb", mp === "wb");
}

// колонок в таблице «Заказов»: считаем один раз, чтобы пустая строка и строка
// поставки не разъезжались с шапкой при добавлении колонки
let ASM_COLS = 11;

function asmQuery(group) {
  const params = new URLSearchParams();
  if ($("aClient").value) params.set("client_id", $("aClient").value);
  const mp = document.querySelector("#aMp button.active");
  if (mp && mp.dataset.mp) params.set("mp", mp.dataset.mp);
  const kind = document.querySelector("#aKind button.active");
  if (kind && kind.dataset.kind) params.set("kind", kind.dataset.kind);
  if ($("aQuery").value.trim()) params.set("q", $("aQuery").value.trim());
  // datetime-local отдаёт 'ГГГГ-ММ-ДДTЧЧ:ММ', в базе храним через пробел
  if ($("aSince").value) params.set("since", $("aSince").value.replace("T", " "));
  if ($("aUntil").value) params.set("until", $("aUntil").value.replace("T", " "));
  if (group) params.set("group", group);
  return params.toString();
}

function asmTabs(groups) {
  state.asmGroups = groups;
  $("aTabs").innerHTML = groups.map((g) => `<button type="button" data-group="${g.code}"${g.code === state.asmGroup ? ' class="active"' : ""}>
    ${esc(g.label)}<span class="cnt">${g.count}</span>
  </button>`).join("");
}

function asmGroupLabel() {
  const hit = (state.asmGroups || []).find((g) => g.code === state.asmGroup);
  return hit ? hit.label : state.asmGroup;
}

let asmLoad = 0;

function asmLoading() {
  const body = $("aTbl") && $("aTbl").querySelector("tbody");
  if (body) body.innerHTML = `<tr><td colspan="${ASM_COLS}" class="asm-wait"><span class="spin"></span>Загружаю вкладку…</td></tr>`;
  if ($("aTabs")) $("aTabs").classList.add("is-wait");
}

async function loadAsm() {
  const mine = ++asmLoad;
  state.pickedAsm.clear();
  state.asm = [];
  state.asmSupplies = [];
  $("aAll").checked = false;
  refreshAsmPick();
  if (!$("aSince").value) {
    const shift = ((document.querySelector("#aShift button.active") || {}).dataset || {}).shift || "today";
    setShift(shift);
  }
  tintMp("view-asm", "aMp");
  asmLoading();
  let res;
  try {
    res = await api("/api/assembly?" + asmQuery(state.asmGroup));
  } catch (e) {
    if (mine !== asmLoad) return;
    $("aTabs").classList.remove("is-wait");
    $("aTbl").querySelector("tbody").innerHTML = `<tr><td colspan="${ASM_COLS}" class="empty">${esc(e.message)}</td></tr>`;
    return;
  }
  if (mine !== asmLoad) return;
  state.asm = res.rows;
  const hasTrack = res.rows.some((r) => r.track);
  ASM_COLS = hasTrack ? 11 : 10;
  $("aTbl").classList.toggle("no-track", !hasTrack);
  renderSyncHealth(res.sync || []);
  state.asmSupplies = res.supplies || [];
  state.pickedAsm.clear();
  // галка «выбрать все» живёт вне таблицы и при перерисовке не сбрасывается сама:
  // иначе она остаётся отмеченной при пустом выборе, и клик по ней снимает выбор
  $("aAll").checked = false;
  $("aTabs").classList.remove("is-wait");
  asmTabs(res.groups);
  refreshAsmPick();
  const body = $("aTbl").querySelector("tbody");
  if (!res.rows.length) {
    body.innerHTML = `<tr><td colspan="${ASM_COLS}" class="empty">Здесь пусто. Проверь период и нажми «Обновить отправления».</td></tr>`;
    return;
  }
  body.innerHTML = asmBodyHtml(res.rows);
}

function kizCell(r) {
  const onList = state.asmGroup === "assembling";
  const fbs = r.kind === "fbs" && (r.marketplace === "wb" || r.marketplace === "ozon");
  if (!onList || !fbs) return r.marks ? String(r.marks) : "—";
  if (r.marks) return `<button type="button" class="kiz-link is-on" data-kiz="${r.id}">КиЗ · ${r.marks}</button>`;
  return `<button type="button" class="kiz-link" data-kiz="${r.id}">${r.marketplace === "ozon" ? "Проверить КиЗ" : "Указать КиЗ"}</button>`;
}

// accepted: WB сохраняет UTC без суффикса, Ozon — московское время.
function asmTimestamp(raw, marketplace) {
  let stamp = String(raw || "").trim().replace(" ", "T");
  if (!stamp) return NaN;
  if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(stamp)) stamp += marketplace === "wb" ? "Z" : "+03:00";
  return Date.parse(stamp);
}

function asmDate(raw, marketplace) {
  const time = asmTimestamp(raw, marketplace);
  if (!Number.isFinite(time)) return "";
  const d = new Date(time + 3 * 60 * 60 * 1000).toISOString();
  return `от ${d.slice(8,10)}.${d.slice(5,7)}.${d.slice(0,4)} ${d.slice(11,16)}`;
}

function asmAge(raw, marketplace, now = Date.now()) {
  const time = asmTimestamp(raw, marketplace);
  if (!Number.isFinite(time) || time > now) return "";
  const minutes = Math.floor((now - time) / 60000);
  const hours = Math.floor(minutes / 60);
  return (hours ? `${hours} ч ` : "") + `${minutes % 60} мин назад`;
}

function asmAgeLate(raw, marketplace, deadline, group, now = Date.now()) {
  if (!["new", "assembling", "ready"].includes(group)) return false;
  const due = asmTimestamp(deadline, marketplace);
  const accepted = asmTimestamp(raw, marketplace);
  return Number.isFinite(due) ? now >= due : Number.isFinite(accepted) && now - accepted >= 24 * 60 * 60 * 1000;
}

function refreshAsmAges() {
  document.querySelectorAll("#aTbl [data-asm-age]").forEach((el) => {
    el.textContent = asmAge(el.dataset.asmAge, el.dataset.ageMp);
    el.classList.toggle("is-late", asmAgeLate(el.dataset.asmAge, el.dataset.ageMp, el.dataset.ageDeadline, el.dataset.ageGroup));
  });
}
setInterval(refreshAsmAges, 60000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refreshAsmAges();
});

function asmRowHtml(r) {
  const items = r.items && r.items.length ? r.items : [{ qty: r.qty, article: "", name: "Обнови отправление: состав не загружен" }];
  const span = `rowspan="${items.length}"`;
  return items.map((item, index) => `<tr data-posting="${r.id}" class="${items.length > 1 ? "posting-item" : ""}">
    ${index ? "" : `<td ${span} class="pick"><input type="checkbox" data-asm="${r.id}"></td>
    <td ${span} class="client">${esc(r.client)}</td>
    <td ${span} class="ext">${esc(r.ext_id)}<span class="badge mp">${esc(r.marketplace)}</span><span class="badge mp">${esc((r.kind || "").toUpperCase())}</span><small>${asmDate(r.accepted, r.marketplace)}</small><small class="order-age${asmAgeLate(r.accepted, r.marketplace, r.deadline, r.group) ? " is-late" : ""}" data-asm-age="${esc(r.accepted || "")}" data-age-mp="${esc(r.marketplace)}" data-age-deadline="${esc(r.deadline || "")}" data-age-group="${esc(r.group || "")}">${asmAge(r.accepted, r.marketplace)}</small>${items.length > 1 ? `<small>${items.length} артикула · ${num(r.qty, 0)} шт всего</small>` : ""}</td>`}
    <td class="ph">${item.image ? `<img src="${esc(item.image)}" alt="" loading="lazy" title="увеличить">` : `<span class="noph"></span>`}</td>
    <td class="artq"><b>${num(item.qty, 0)} шт</b> · ${item.article ? `<button type="button" class="artlink" data-art="${esc(item.article)}" title="Найти этот артикул">${esc(item.article)}</button>` : "—"}</td>
    <td class="nm" title="${esc(item.name)}">${esc(item.name || "—")}</td>
    ${index ? "" : `<td ${span} class="platform-status">${esc(r.status || "Не проверен")}</td>
    <td ${span} class="trk track-col">${esc(r.track || "—")}</td>
    <td ${span} class="dest">${r.office ? esc(r.office) : "—"}${r.cargo ? `<span class="cargo">${esc(r.cargo)}</span>` : ""}</td>
    <td ${span} class="sup">${r.supply ? `<span class="badge supply">${esc(r.supply)}</span>` : "—"}${r.box ? `<span class="badge box">${esc(r.box)}</span>` : ""}</td>
    <td ${span} class="num">${kizCell(r)}</td>`}
  </tr>`).join("");
}

function wbSupplyShort(state) {
  if (state === "ready") return "на отгрузке";
  if (state === "delivered") return "сдана";
  return "сборка";
}

function wbSupplyTrack(state) {
  if (state === "ready") return "ожидают отгрузки";
  if (state === "delivered") return "передана";
  return "на сборке";
}

function wbSupplyPill(supply) {
  if (supply.state === "open") return "На сборке";
  if (supply.state === "ready") return "Ожидают отгрузки";
  return "Сдана " + (supply.delivered || "");
}

// Поставка — та же строка таблицы, что и заказ, но с бейджем и полосой WB.
// Задания внутри не раскрываем: состав, короба и сдача живут в окне поставки.
function asmSupplyHtml(sup, rows) {
  const visibleQty = rows.reduce((a, r) => a + Number(r.qty || 0), 0);
  const shipped = state.asmGroup === "shipped";
  const qty = shipped ? Number(sup.qty ?? visibleQty) : (visibleQty || Number(sup.qty || 0));
  const subset = shipped && rows.length < sup.orders
    ? `<small>По фильтрам: ${num(rows.length, 0)} из ${num(sup.orders, 0)} зак.</small>` : "";
  const status = [...new Set(rows.map((r) => r.status).filter(Boolean))].join("; ") || wbSupplyTrack(sup.state);
  const tracks = [...new Set(rows.map((r) => r.track).filter(Boolean))].join(", ");
  return `<tr class="sup-head" data-supply="${esc(sup.ext_id)}" data-sid="${sup.id}" title="Открыть поставку">
    <td class="pick"><input type="checkbox" data-supbox="${esc(sup.ext_id)}" title="Выбрать все задания поставки"></td>
    <td class="client">${esc(sup.client)}</td>
    <td class="ext">${esc(sup.ext_id)}<small>${asmDate(sup.created)}</small><small>${num(sup.orders, 0)} зак.</small><span class="badge mp">WB</span><span class="badge mp">FBS</span></td>
    <td class="ph"></td>
    <td class="artq"><b>${num(qty, 0)} шт${shipped ? " в поставке" : ""}</b>${subset}</td>
    <td class="nm">Открыть поставку · ${num(sup.boxes, 0)} кор.</td>
    <td class="platform-status" title="${esc(status)}">${esc(status)}</td>
    <td class="trk track-col">${esc(tracks || "—")}</td>
    <td class="dest">${esc(sup.office || "Точка не выбрана")}</td>
    <td class="sup"><span class="badge supply">${esc(sup.ext_id)}</span></td>
    <td class="num">${rows.reduce((n, r) => n + Number(r.marks || 0), 0) || "—"}</td>
  </tr>`;
}

function renderSyncHealth(rows) {
  const labels = { fbs: "Заказы FBS", fbo: "Заказы FBO", statuses: "Статусы FBS", supplies: "Поставки WB", ms_fbs: "МойСклад FBS", ms_fbo: "МойСклад FBO" };
  rows = rows || [];
  const errors = rows.filter((r) => r.error).length;
  const stale = rows.filter((r) => !r.error && r.stale).length;
  $("syncBtn").textContent = "Обновления";
  $("syncBtn").classList.remove("is-bad", "is-warn");
  $("syncSub").textContent = !rows.length
    ? "Сведений ещё нет."
    : errors
      ? "Ошибок " + errors + "."
      : stale
        ? "Требуют проверки " + stale + "."
        : "Все кабинеты обновлены.";
  $("syncList").innerHTML = rows.length ? rows.map((r) => {
    const stamp = r.success ? new Date(r.success).toLocaleString("ru-RU", {timeZone: "Europe/Moscow"}) : "ещё не проверено";
    const note = r.error || (r.stale ? "Нужна повторная сверка" : "Обновлено");
    const flow = r.stream.replace(/^ms_/, "");
    const source = r.marketplace === "wb"
      ? { fbs: "orders/new и orders", fbo: "supplier/orders" }
      : { fbs: "posting/fbs/list", fbo: "posting/fbo/list" };
    const date = (value) => new Date(value).toLocaleDateString("ru-RU", {timeZone: "Europe/Moscow"});
    const window = r.window_start && r.attempt ? ` · ${date(r.window_start)} – ${date(r.attempt)}` : "";
    const detail = source[flow] ? `<br>Источник · ${esc(source[flow] + window)}` : "";
    return `<p><b>${esc(r.client)} · ${esc(r.marketplace.toUpperCase())} · ${esc(r.name || "")} · ${esc(labels[r.stream])}</b>${detail}<br>Успешное обновление: ${esc(stamp)} МСК · ${esc(note)}</p>`;
  }).join("") : `<div class="empty">Подробности появятся после загрузки заказов.</div>`;
}

function asmBodyHtml(rows) {
  const stamp = (raw, mp) => {
    const time = asmTimestamp(raw, mp);
    return Number.isFinite(time) ? time : -Infinity;
  };
  const newest = (a, b) => b.time - a.time || b.id - a.id;
  const orderEntry = (r) => ({time: stamp(r.accepted, r.marketplace), id: r.id, row: r});
  const orders = rows.map(orderEntry).sort(newest);
  if (state.asmGroup === "new" || state.asmGroup === "archived") {
    return orders.map((entry) => asmRowHtml(entry.row)).join("");
  }
  const bySupply = new Map();
  const entries = [];
  orders.forEach((entry) => {
    const r = entry.row;
    if (r.supply) {
      if (!bySupply.has(r.supply)) bySupply.set(r.supply, []);
      bySupply.get(r.supply).push(r);
    } else {
      entries.push(entry);
    }
  });
  const openOnly = state.asmGroup === "assembling";
  (state.asmSupplies || []).forEach((sup) => {
    const kids = bySupply.get(sup.ext_id) || [];
    bySupply.delete(sup.ext_id);
    if (openOnly && sup.state === "delivered") return;
    // Сортируем по дате, показанной в строке поставки, вместе с заказами.
    entries.push({time: stamp(sup.created), id: sup.id, supply: sup, kids});
  });
  bySupply.forEach((kids) => kids.forEach((r) => entries.push(orderEntry(r))));
  return entries.sort(newest).map((entry) => entry.supply
    ? asmSupplyHtml(entry.supply, entry.kids)
    : asmRowHtml(entry.row)).join("");
}

function hidePrintMenu() {
  ["aPrintMenu", "aPrintReadyMenu", "wbPrintMenu"].forEach((id) => {
    const el = $(id);
    if (el) el.hidden = true;
  });
}

// Поставка живёт сразу в нескольких вкладках: часть заданий ещё на сборке,
// часть уже «ожидают отгрузки». В таблице текущей вкладки видны не все.
// Печать и галка на строке поставки должны брать весь состав, не только вкладку.
function supplyMembers(ext) {
  const sup = (state.asmSupplies || []).find((s) => s.ext_id === ext);
  if (sup && sup.ship_ids && sup.ship_ids.length) return sup.ship_ids.map(Number);
  return state.asm.filter((r) => r.supply === ext).map((r) => r.id);
}

function pickedAsmExpanded() {
  const ids = new Set(state.pickedAsm);
  if (state.asmGroup === "archived") return [...ids];
  (state.asmSupplies || []).forEach((s) => {
    const members = (s.ship_ids || []).map(Number);
    if (members.some((id) => ids.has(id))) members.forEach((id) => ids.add(id));
  });
  return [...ids];
}

function refreshAsmDock() {
  const group = state.asmGroup;
  $("aActsNew").hidden = group !== "new";
  $("aActsAssembling").hidden = group !== "assembling";
  $("aActsReady").hidden = group !== "ready";
  if (group !== "assembling" && group !== "ready") hidePrintMenu();
  const shipTools = ["shipped", "pickup", "delivered", "archived"].includes(group);
  $("aPicking").hidden = group !== "new" && group !== "assembling";
  $("aWeekly").hidden = !shipTools;
  $("shReport").hidden = !shipTools;
  $("shExport").hidden = !shipTools;
}

// после перерисовки тела таблицы галочки надо расставить заново: разметка новая,
// а выбор оператора живёт в state
function restoreAsmPick() {
  $("aTbl").querySelectorAll("input[data-asm]").forEach((b) => {
    b.checked = state.pickedAsm.has(Number(b.dataset.asm));
  });
  $("aTbl").querySelectorAll("input[data-supbox]").forEach((b) => {
    const kids = supplyMembers(b.dataset.supbox);
    b.checked = kids.length > 0 && kids.every((id) => state.pickedAsm.has(id));
  });
  refreshAsmPick();
}

function refreshAsmPick() {
  const n = state.pickedAsm.size;
  const marks = state.asm.filter((r) => state.pickedAsm.has(r.id)).reduce((a, r) => a + (r.marks || 0), 0);
  $("aSel").textContent = n ? "Выбрано " + n : "Ничего не выбрано";
  ["aWork", "aDone", "aPrint", "aPrintReady", "aShipped"].forEach((id) => { $(id).disabled = !n; });
  const canKiz = state.asmGroup === "assembling" && n >= 1;
  $("aKiz").disabled = !canKiz;
  $("aKiz").textContent = n > 1 ? "КиЗ · " + n : "КиЗ";
  if (!n) hidePrintMenu();
  $("shReport").disabled = !n;
  $("shExport").disabled = marks === 0;
  $("aTbl").querySelectorAll("tr").forEach((tr) => {
    const box = tr.querySelector("input[data-asm]");
    const sup = tr.querySelector("input[data-supbox]");
    tr.classList.toggle("picked", state.pickedAsm.has(Number(tr.dataset.posting)) || !!(box && box.checked) || !!(sup && sup.checked));
  });
  refreshAsmDock();
}

$("aTabs").onclick = (e) => {
  const btn = e.target.closest("button[data-group]");
  if (!btn || $("aTabs").classList.contains("is-wait")) return;
  state.asmGroup = btn.dataset.group;
  $("aTabs").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === btn));
  loadAsm();
};

$("aClientQ").onfocus = () => openCombo($("aClientQ"), $("aClientList"), fillAsmCombo);
$("aClientQ").oninput = () => {
  fillAsmCombo($("aClientQ").value);
  $("aClientList").hidden = false;
  if (!$("aClientQ").value.trim() && $("aClient").value) {
    $("aClient").value = "";
    loadAsm();
  }
};
$("aClientQ").onkeydown = (e) => {
  if (e.key === "Escape") $("aClientList").hidden = true;
  if (e.key === "Enter") {
    e.preventDefault();
    const first = $("aClientList").querySelector(".combo-item[data-id]");
    if (first) pickAsmClient(first.dataset.id, first.textContent);
  }
};
$("aClientList").onclick = (e) => {
  const btn = e.target.closest(".combo-item[data-id]");
  if (btn) pickAsmClient(btn.dataset.id, btn.textContent);
};

$("aMp").onclick = (e) => {
  const btn = e.target.closest("button[data-mp]");
  if (!btn) return;
  $("aMp").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === btn));
  loadAsm();
};

$("aKind").onclick = (e) => {
  const btn = e.target.closest("button[data-kind]");
  if (!btn) return;
  $("aKind").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === btn));
  loadAsm();
};

$("aShift").onclick = (e) => {
  const btn = e.target.closest("button[data-shift]");
  if (!btn) return;
  $("aShift").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === btn));
  setShift(btn.dataset.shift);
  loadAsm();
};

$("aNow").onclick = () => {
  $("aUntil").value = localStamp(new Date());
  $("aShift").querySelectorAll("button").forEach((b) => b.classList.remove("active"));
  loadAsm();
};

$("aSince").onchange = $("aUntil").onchange = () => {
  $("aShift").querySelectorAll("button").forEach((b) => b.classList.remove("active"));
  loadAsm();
};

let asmTimer = null;
$("aQuery").oninput = () => {
  clearTimeout(asmTimer);
  asmTimer = setTimeout(loadAsm, 250);
};

function photoZoomSrc(url) {
  return (url || "")
    .replace("/images/tm/", "/images/c516x688/")
    .replace("/wc50/", "/wc400/");
}

function openPhoto(url) {
  $("photoZoomImg").src = photoZoomSrc(url);
  $("photoZoom").hidden = false;
  $("photoZoom").classList.add("on");
}

function closePhoto() {
  $("photoZoom").classList.remove("on");
  $("photoZoom").hidden = true;
  $("photoZoomImg").src = "";
}

$("photoZoom").onclick = closePhoto;
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && $("photoZoom").classList.contains("on")) closePhoto();
});

$("aTbl").onclick = (e) => {
  const pic = e.target.closest("td.ph img");
  if (pic) {
    openPhoto(pic.src);
    return;
  }
  const kizBtn = e.target.closest("button[data-kiz]");
  if (kizBtn) {
    if (state.asmGroup !== "new") openKizQueue([Number(kizBtn.dataset.kiz)], { manual: true });
    return;
  }
  const art = e.target.closest("button[data-art]");
  if (art) {
    // клик по артикулу отбирает ровно этот артикул: так оператор набирает
    // партию под печать этикеток одним движением
    $("aQuery").value = $("aQuery").value === art.dataset.art ? "" : art.dataset.art;
    loadAsm();
    return;
  }
  const supbox = e.target.closest("input[data-supbox]");
  if (supbox) {
    // галка на поставке отмечает все её задания: кнопки дока работают по id
    const ext = supbox.dataset.supbox;
    const kids = supplyMembers(ext);
    kids.forEach((id) => { if (supbox.checked) state.pickedAsm.add(id); else state.pickedAsm.delete(id); });
    restoreAsmPick();
    return;
  }
  const head = e.target.closest("tr.sup-head");
  if (head) {
    openWb(head.dataset.sid);
    return;
  }
  const tr = e.target.closest("tbody tr");
  const box = tr && (tr.querySelector("input[data-asm]") || (tr.dataset.posting && $("aTbl").querySelector(`input[data-asm="${Number(tr.dataset.posting)}"]`)));
  if (!box) return;
  if (e.target !== box) box.checked = !box.checked;
  const id = Number(box.dataset.asm);
  if (box.checked) state.pickedAsm.add(id); else state.pickedAsm.delete(id);
  refreshAsmPick();
};

$("aAll").onclick = () => {
  // таблица — вся текущая вкладка с фильтром, не страница из 100
  const on = $("aAll").checked;
  state.pickedAsm.clear();
  if (on) state.asm.forEach((r) => state.pickedAsm.add(r.id));
  restoreAsmPick();
};

async function asmWork(stateCode, nextGroup, label) {
  const ids = [...state.pickedAsm];
  if (!ids.length) return;
  say($("aMsg"), "Сохраняю…");
  try {
    await api("/api/assembly/work", { method: "POST", body: JSON.stringify({ ids, state: stateCode }) });
    say($("aMsg"), label + ": " + ids.length, "ok");
    state.asmGroup = nextGroup;
    await loadAsm();
  } catch (e) {
    say($("aMsg"), e.message, "bad");
  }
}

// открытые поставки WB в выборке: по ним спрашиваем число коробов. Заранее по
// габариту не отказываем — короба зависят от выбранной в ЛК точки, и ответит
// на это только площадка
function pickedPickupSupplies() {
  const exts = new Set(state.asm.filter((r) => state.pickedAsm.has(r.id) && r.supply).map((r) => r.supply));
  return (state.asmSupplies || []).filter((s) => exts.has(s.ext_id) && s.state === "open");
}

// Для непустой поставки доступен хотя бы один короб, как на сервере.
function wbBoxLimit(orders) {
  const count = Math.max(0, Math.floor(Number(orders) || 0));
  return count ? Math.max(1, Math.floor(count / 2)) : 0;
}

async function asmDone() {
  const ids = [...state.pickedAsm];
  if (!ids.length) return;
  let boxes = 0;
  const supplies = pickedPickupSupplies();
  if (supplies.length === 1) {
    const sup = supplies[0];
    const limit = Math.max(0, wbBoxLimit(sup.orders) - Number(sup.boxes || 0));
    const answer = await askNumber(
      "Сколько коробов в поставке " + sup.ext_id + "?",
      "WB печатает QR на короб, а не на поставку. Заведи столько коробов, сколько реально собрал:"
        + " максимум " + wbBoxLimit(sup.orders) + " при " + sup.orders + " заданиях (половина с округлением вниз; для одного задания — один короб), уже создано " + sup.boxes + "."
        + " Состав короба площадке не передаётся, его заводит ПВЗ при приёмке. Ноль — пропустить.",
      "Собрано",
      limit ? 1 : 0,
      0,
      limit
    );
    if (answer === false) return;
    boxes = Number(answer) || 0;
  } else if (supplies.length > 1) {
    const okay = await ask(
      "В выборке " + supplies.length + " поставки",
      "Короба заводятся на одну поставку за раз: число у них своё. Отметить задания собранными без коробов?",
      "Собрано без коробов"
    );
    if (!okay) return;
  }
  $("aDone").disabled = true;
  const label = $("aDone").textContent;
  $("aDone").textContent = "Собираю…";
  say($("aMsg"), "Собираю на площадке…");
  try {
    const res = await api("/api/assembly/ship", { method: "POST", body: JSON.stringify({ ids, split: true, boxes }) });
    const bits = [];
    if (res.shipped) bits.push("Ozon собрано на площадке: " + res.shipped);
    if ((res.boxes || []).length) bits.push("коробов заведено: " + res.boxes.length + " (" + res.boxes.join(", ") + ")");
    if (res.marked) bits.push("отмечено складом: " + res.marked);
    const notes = (res.notes || []).join("\n");
    say($("aMsg"), (bits.join(" · ") || "Готово") + (notes ? "\n" + notes : ""), notes ? "" : "ok");
    // При отказе Ozon оставляем не собранные задания перед глазами.
    if (!notes && (res.shipped || res.marked)) state.asmGroup = "ready";
    await loadAsm();
  } catch (e) {
    say($("aMsg"), e.message, "bad");
  }
  $("aDone").textContent = label;
  refreshAsmPick();
}

function zak(n) {
  const n10 = n % 10;
  const n100 = n % 100;
  if (n10 === 1 && n100 !== 11) return n + " задание";
  if (n10 >= 2 && n10 <= 4 && (n100 < 12 || n100 > 14)) return n + " задания";
  return n + " заданий";
}

function wbFresh(ids) {
  const want = new Set(ids.map(Number));
  return state.asm.filter((r) => want.has(r.id) && r.marketplace === "wb" && r.kind === "fbs" && !r.supply);
}

// Открытая поставка WB есть — склад сам решает, добавить в неё или создать новую.
// Так в личном кабинете: нет поставки, создаётся сама; есть — спрашивают.
function chooseSupply(groups, opts) {
  return new Promise((resolve) => {
    let settled = false;
    const chosen = {};
    const onKey = (e) => { if (e.key === "Escape") done(null); };
    function done(value) {
      if (settled) return;
      settled = true;
      document.removeEventListener("keydown", onKey);
      $("supplyModal").classList.remove("on");
      resolve(value);
    }
    const one = groups.length === 1;
    $("supplyTitle").textContent = one ? "Куда добавить " + zak(groups[0].count) : "Куда добавить задания";
    $("supplyText").textContent = (opts && opts.kiz)
      ? "Чтобы внести КиЗ, WB сначала кладёт задание в поставку. Добавь в открытую или создай новую. Вынуть потом нельзя."
      : "WB не даёт вынуть задание из поставки. Если в открытой лежат заказы, которые не отправляются, создай новую.";
    $("supplyList").innerHTML = groups.map((g) => {
      const head = one ? "" : `<p class="supply-group">${esc(g.client)} · ${esc(g.cargo)} · ${zak(g.count)}</p>`;
      const items = (g.supplies || []).map((s) => `<button type="button" class="pick-item" data-key="${esc(g.key)}" data-supply="${s.id}">
        <span class="pick-main"><b>Добавить в ${esc(s.ext_id)}</b><small>${s.orders} зак. · ${esc(s.office)}${s.name ? " · " + esc(s.name) : ""}</small></span>
      </button>`).join("");
      const create = `<button type="button" class="pick-item" data-key="${esc(g.key)}" data-supply="new">
        <span class="pick-main"><b>Создать новую</b><small>Эти задания в открытую поставку не попадут</small></span>
      </button>`;
      return head + items + create;
    }).join("");
    $("supplyOk").hidden = one;
    $("supplyOk").disabled = true;
    $("supplyCancel").onclick = () => done(null);
    $("supplyOk").onclick = () => {
      if (Object.keys(chosen).length < groups.length) return;
      done(chosen);
    };
    $("supplyList").onclick = (e) => {
      const btn = e.target.closest("button[data-key]");
      if (!btn) return;
      const key = btn.dataset.key;
      chosen[key] = btn.dataset.supply === "new" ? "new" : Number(btn.dataset.supply);
      $("supplyList").querySelectorAll("button[data-key]").forEach((b) => {
        if (b.dataset.key === key) b.classList.toggle("is-on", b === btn);
      });
      if (one) done(chosen);
      else $("supplyOk").disabled = Object.keys(chosen).length < groups.length;
    };
    $("supplyModal").onclick = (e) => { if (e.target === $("supplyModal")) done(null); };
    document.addEventListener("keydown", onKey);
    $("supplyModal").classList.add("on");
  });
}

async function takeAssembly(ids, opts) {
  const fresh = wbFresh(ids);
  say($("aMsg"), fresh.length ? "Смотрю открытые поставки…" : "Беру в сборку…");
  const pre = await api("/api/assembly/take", { method: "POST", body: JSON.stringify({ ids, preview: true }) });
  let choices = null;
  if (pre.need_choice) {
    choices = await chooseSupply(pre.groups, opts || {});
    if (!choices) return null;
  } else {
    const okay = await ask(
      fresh.length
        ? "Открыть поставку WB на " + fresh.length + " заданий?"
        : "Взять " + ids.length + " заданий в сборку?",
      fresh.length
        ? ((opts && opts.kiz)
          ? "Открытой поставки нет, создастся новая, и сразу откроется ввод КиЗ. Вынуть задание из поставки WB не даёт."
          : "Открытой поставки нет, поэтому создастся новая. Задание уйдёт в сборку вместе с ней. Вынуть его WB не даёт. Разная габаритность уйдёт в разные поставки.")
        : "Задания перейдут на вкладку «На сборке».",
      "Взять в сборку"
    );
    if (!okay) return null;
  }
  say($("aMsg"), "Открываю поставку и беру в сборку…");
  const body = { ids };
  if (choices) body.choices = choices;
  const res = await api("/api/assembly/take", { method: "POST", body: JSON.stringify(body) });
  if (res.need_choice) {
    choices = await chooseSupply(res.groups, opts || {});
    if (!choices) return null;
    return await api("/api/assembly/take", { method: "POST", body: JSON.stringify({ ids, choices }) });
  }
  return res;
}

async function asmTake() {
  const ids = [...state.pickedAsm];
  if (!ids.length) return;
  $("aWork").disabled = true;
  const label = $("aWork").textContent;
  $("aWork").textContent = "Беру…";
  try {
    const res = await takeAssembly(ids);
    if (!res) {
      say($("aMsg"), "");
      return;
    }
    const bits = (res.supplies || []).map((s) => s.ext_id + ": " + s.orders);
    if (res.marked) bits.push("отмечено складом: " + res.marked);
    const notes = (res.notes || []).join("\n");
    say($("aMsg"), (bits.join(" · ") || "Готово") + (notes ? "\n" + notes : ""), notes ? "" : "ok");
    state.asmGroup = "assembling";
    await loadAsm();
  } catch (e) {
    say($("aMsg"), e.message, "bad");
  }
  $("aWork").textContent = label;
  refreshAsmPick();
}

$("aWork").onclick = asmTake;
$("aDone").onclick = asmDone;

// коды маркировки: склад пикает сканером, отправляем на площадку набором

if ($("markConflicts")) $("markConflicts").ontoggle = async () => {
  if (!$("markConflicts").open) return;
  const list = $("markConflictList");
  list.textContent = "Проверяю складские записи…";
  try {
    const { groups } = await api("/api/marking/conflicts");
    list.textContent = groups.length ? "Сверь эти задания по упаковкам и документам возврата." : "Совпадений в складском учёте нет.";
    for (const orders of groups) {
      const item = document.createElement("p");
      item.textContent = orders.map(o => [o.marketplace.toUpperCase(), o.order, o.article, o.date].filter(Boolean).join(" · ")).join(" ↔ ");
      list.append(item);
    }
  } catch (e) { list.textContent = e.message; }
};

let kizState = { ids: [], index: 0, id: 0, need: 0, codes: [], products: [], assignments: {} };

const kizLayoutMessage = "В коде есть русские буквы. Переключи клавиатуру на ENG, очисти этот ввод и отсканируй код заново. Отправка заблокирована.";
function kizHasRussian(text) { return /[\u0400-\u052f№]/.test(String(text || "")); }
function kizCheckLayout() {
  const input = $("kizInput");
  const bad = kizHasRussian(input.value) || kizState.codes.some(kizHasRussian);
  $("kizLayoutWarning").hidden = !bad;
  input.setAttribute("aria-invalid", String(bad));
  $("kizSend").disabled = bad || kizBusy || kizState.canSubmit === false || (!input.value.trim() && !kizState.codes.length);
  return !bad;
}
let kizProductSelection = "";
function kizRender() {
  const have = kizState.codes.length;
  const need = kizState.need;
  const matched = kizState.canSubmit !== false && need > 0 && have === need;
  $("kizCount").textContent = need
    ? "Нужно кодов: " + need + " · внесено: " + have + (matched ? ". Нажми «Отправить»" : "")
    : kizState.canSubmit === false ? "Ввод КиЗ недоступен" : "Внесено кодов: " + have;
  $("kizCount").classList.toggle("is-ok", matched);
  $("kizClear").disabled = kizBusy || kizState.canSubmit === false;
  $("kizList").innerHTML = have
    ? kizState.codes.map((code, i) => {
      const product = (kizState.products || []).find((p) => String(p.product_id) === String((kizState.assignments || {})[code]));
      return `<div class="kiz-item"><span>${i + 1}</span><code>${product ? `<b>${esc(product.article)}</b><br>` : ""}${esc(code)}</code>${kizState.canSubmit === false ? "" : `<button type="button" data-kiz-del="${i}">Убрать</button>`}</div>`;
    }).join("")
    : `<div class="empty">Пока ничего не просканировано.</div>`;
  const more = kizState.ids.length > 1 && kizState.index < kizState.ids.length - 1;
  $("kizSend").textContent = more ? "Отправить и дальше" : "Отправить на площадку";
  $("kizSend").disabled = (!have && !$("kizInput").value.trim()) || kizState.canSubmit === false;
  $("kizInput").disabled = kizState.canSubmit === false;
  const products = (kizState.products || []).filter((p) => p.marked);
  $("kizProductWrap").hidden = products.length < 2;
  const selected = $("kizProduct").value;
  $("kizProduct").innerHTML = '<option value="">Выбери артикул</option>' + products.map((p) => {
    const count = kizState.codes.filter((code) => String((kizState.assignments || {})[code]) === String(p.product_id)).length;
    return `<option value="${esc(p.product_id)}">${esc(p.article || p.name)} · ${count} из ${p.quantity}</option>`;
  }).join("");
  $("kizProduct").value = selected;
  kizProductSelection = selected;
  kizCheckLayout();
}

// ЙЦУКЕН → та клавиша, которую сканер жал на латинской раскладке.
const RU_LAYOUT = "йцукенгшщзхъфывапролджэячсмитьбю.ёЙЦУКЕНГШЩЗХЪФЫВАПРОЛДЖЭЯЧСМИТЬБЮ,Ё\"№;:?/";
const EN_LAYOUT = "qwertyuiop[]asdfghjkl;'zxcvbnm,./`QWERTYUIOP{}ASDFGHJKL:\"ZXCVBNM<>?~@#$^&|";
function layoutToEn(text) {
  const src = String(text || "");
  if (!/[А-Яа-яЁё№]/.test(src)) return src;
  let out = "";
  for (const ch of src) {
    const i = RU_LAYOUT.indexOf(ch);
    out += i >= 0 ? EN_LAYOUT[i] : ch;
  }
  return out;
}

// Numeric-only diagnostics: no code characters or clipboard contents leave here.
let kizTrace = [];
let kizTraceTime = performance.now();
let kizExpectedInput = null;
let kizKeyText = "";
let kizKeyTraceUsable = true;
$("kizInput").addEventListener("keydown", (e) => {
  if (kizBusy) return;
  const gs = e.key === "\u001d" || (e.ctrlKey && !e.altKey && !e.metaKey && (e.code === "BracketRight" || e.key === "]"));
  if (gs) kizKeyText += "\u001d";
  else if (e.ctrlKey || e.altKey || e.metaKey || e.isComposing) kizKeyTraceUsable = false;
  else if (e.key === "Enter") kizKeyText += "\n";
  else if (e.key && e.key.length === 1) kizKeyText += e.key;
  else if (["Backspace", "Delete", "Home", "End", "ArrowLeft", "ArrowRight"].includes(e.key)) kizKeyTraceUsable = false;
});
$("kizInput").addEventListener("paste", () => { kizKeyTraceUsable = false; });
const kizInputTypes = ["insertText", "insertLineBreak", "insertParagraph", "insertFromPaste", "insertReplacementText", "deleteContentBackward", "deleteContentForward", "insertCompositionText"];
function kizTraceEvent(type, e, match = -1) {
  const input = $("kizInput");
  const now = performance.now();
  const key = e && e.key || "";
  const keyClass = key.length === 1 ? 1 : ["Enter", "Backspace", "Delete", "Home", "End", "ArrowLeft", "ArrowRight", "Tab"].indexOf(key) + 2;
  kizTrace.push([type, Math.min(60000, Math.round(now - kizTraceTime)), input.value.length,
    input.selectionStart || 0, input.selectionEnd || 0, e && e.data ? e.data.length : 0,
    kizInputTypes.indexOf(e && e.inputType), match,
    e ? (+e.ctrlKey + 2 * +e.altKey + 4 * +e.shiftKey + 8 * +e.metaKey) || 0 : 0, keyClass]);
  kizTraceTime = now;
  if (kizTrace.length > 800) kizTrace.shift();
}
$("kizInput").addEventListener("beforeinput", (e) => {
  const input = $("kizInput");
  const data = e.inputType === "insertLineBreak" || e.inputType === "insertParagraph" ? "\n" : e.data;
  kizExpectedInput = data != null && e.inputType.startsWith("insert")
    ? input.value.slice(0, input.selectionStart) + data + input.value.slice(input.selectionEnd) : null;
  kizTraceEvent(2, e);
});

// Native multiline input: never rewrite characters/caret during a scan.
let kizScanTimer = null;
let kizAltDigits = null;
function kizResetScan() {
  clearTimeout(kizScanTimer);
  kizScanTimer = null;
}
function kizFlushScan() {
  kizResetScan();
  const input = $("kizInput");
  const raw = input.value;
  try { kizScanCodes(raw); }
  catch (e) { say($("kizMsg"), e.message, "bad"); return false; }
  kizTraceEvent(4);
  // Compare two observed streams locally; log lengths/first mismatch, never text.
  let firstDiff = -1;
  for (let i = 0; i < Math.max(raw.length, kizKeyText.length); i++) {
    if (raw[i] !== kizKeyText[i]) { firstDiff = i; break; }
  }
  kizTrace.push([5, 0, raw.length, kizKeyText.length, firstDiff, 0, -1, +kizKeyTraceUsable, 0, 0]);
  kizKeyText = ""; kizKeyTraceUsable = true;
  input.value = "";
  if (raw.trim()) kizAdd(raw);
  return true;
}
function kizWaitScan() {
  kizResetScan();
  // Never clear a native scan on an idle timeout: pauses are not code boundaries.
  // Parse only on the explicit Send action, keeping the complete original draft.
  try {
    const draft = kizScanCodes($("kizInput").value);
    const count = new Set([...kizState.codes, ...draft]).size;
    $("kizCount").textContent = "Нужно кодов: " + kizState.need + " · в списке и поле: " + count + ". После сканирования нажми «Отправить».";
  } catch (_) { /* Keep an unfinished draft untouched. */ }
  kizCheckLayout();
}
function kizScanCodes(raw) {
  const codes = [];
  if (kizHasRussian(raw)) throw new Error(kizLayoutMessage);
  for (const part of String(raw || "").split(/[\r\n]+/)) {
    const text = part.trim();
    if (!text) continue;
    if (/^(?:\]d2)?01\d{14}21/.test(text)) codes.push(text);
    else if (codes.length) codes[codes.length - 1] += text;
    else throw new Error("Получен фрагмент КиЗ без начала. Отсканируй полный код заново.");
  }
  return codes;
}

function kizAdd(raw) {
  if (kizState.canSubmit === false) return;
  let added = 0;
  let dupe = 0;
  let scanned;
  try { scanned = kizScanCodes(raw); }
  catch (e) { say($("kizMsg"), e.message, "bad"); return; }
  scanned.forEach((part) => {
    const code = part.trim();
    if (!code) return;
    if (kizState.codes.includes(code)) { dupe += 1; return; }
    const products = (kizState.products || []).filter((p) => p.marked);
    if (products.length) {
      const gtin = code.replace(/^\]d2/, "").match(/^01(\d{14})/);
      const matches = gtin ? products.filter((p) => p.gtin && String(p.gtin).padStart(14, "0") === gtin[1]) : [];
      const selected = $("kizProduct").value;
      const product = matches.length === 1 ? matches[0] : products.length === 1 ? products[0] : products.find((p) => String(p.product_id) === selected);
      if (!product) { say($("kizMsg"), "Выбери артикул этого кода перед сканированием.", "bad"); return; }
      const count = kizState.codes.filter((c) => String(kizState.assignments[c]) === String(product.product_id)).length;
      if (count >= product.quantity) { say($("kizMsg"), "Для этого артикула уже внесены все коды. Выбери следующий.", "bad"); return; }
      kizState.assignments[code] = product.product_id;
    }
    kizState.codes.push(code);
    added += 1;
  });
  if (dupe) say($("kizMsg"), "Этот код уже в списке — второй раз не беру.", "bad");
  else if (added) say($("kizMsg"), "");
  kizRender();
}

function kizTargets(ids) {
  const want = new Set(ids.map(Number));
  return [...want].filter((id) => {
    const r = state.asm.find((x) => x.id === id);
    return r && r.kind === "fbs" && (r.marketplace === "wb" || r.marketplace === "ozon");
  });
}

async function openKizFromPick() {
  if (state.asmGroup === "new") return;
  const ids = kizTargets([...state.pickedAsm]);
  if (!ids.length) {
    say($("aMsg"), "КиЗ вносится по заказам FBS.", "bad");
    return;
  }
  await openKizQueue(ids, { manual: true });
}

let kizLoad = 0;
async function loadKizStep() {
  kizKeyText = ""; kizKeyTraceUsable = true;
  kizTrace = []; kizExpectedInput = null; kizTraceTime = performance.now();
  kizResetScan();
  const mine = ++kizLoad;
  const id = kizState.ids[kizState.index];
  kizState.id = id;
  kizState.need = 0;
  kizState.marketplace = "";
  kizState.canSubmit = false;
  kizState.codes = [];
  kizState.products = [];
  kizState.assignments = {};
  $("kizRemoveRemote").hidden = true;
  $("kizRefresh").hidden = true;
  const total = kizState.ids.length;
  $("kizStep").textContent = total > 1 ? (kizState.index + 1) + " из " + total : "";
  $("kizSkip").hidden = total < 2;
  const localRow = state.asm.find((r) => Number(r.id) === Number(id));
  const identity = localRow ? `${localRow.ext_id || id} · ${localRow.article || localRow.name || ""}` : `Отправление ${id}`;
  $("kizSub").textContent = identity + " · Проверяю требования площадки…";
  $("kizInput").value = "";
  say($("kizMsg"), "");
  kizRender();
  try {
    const res = await api("/api/assembly/" + id + "/kiz");
    if (mine !== kizLoad) return;
    if (!kizState.manual && res.marketplace === "ozon" && res.skip_scan === true && res.need === 0 && !res.state_blocked) {
      if (kizState.index < kizState.ids.length - 1) {
        kizState.index += 1;
        return await loadKizStep();
      }
      $("kizModal").classList.remove("on");
      await loadAsm();
      return;
    }
    kizState.marketplace = res.marketplace;
    kizState.manualGtin = res.manual_gtin_check === true;
    kizState.article = res.article || res.name || res.ext_id;
    kizState.canSubmit = res.can_submit !== false;
    $("kizRefresh").hidden = !res.pending && (res.marketplace !== "wb" || kizState.canSubmit);
    $("kizRemoveRemote").hidden = res.marketplace !== "ozon" || !res.have || !res.can_submit;
    kizState.need = res.need || 0;
    const allowedIds = new Set((res.products || []).filter((p) => p.required || (kizState.manual && p.marked)).map((p) => String(p.product_id)));
    const allowedCodes = new Set((res.assignments || []).filter((a) => allowedIds.has(String(a.product_id))).map((a) => a.code));
    kizState.codes = (res.codes || []).filter((code) => res.marketplace !== "ozon" || allowedCodes.has(code));
    kizState.products = (res.products || []).map((p) => res.marketplace === "ozon" && !kizState.manual ? { ...p, marked: p.required } : p);
    kizState.assignments = Object.fromEntries((res.assignments || []).map((a) => [a.code, a.product_id]));
    const mp = res.marketplace === "wb" ? "WB" : "Ozon";
    const title = kizState.products.length > 1 ? kizState.products.map((p) => `${p.article || p.name}: ${p.quantity} шт`).join("; ") : res.article || res.name || "";
    $("kizSub").textContent = mp + " " + res.ext_id + " · " + title + " · " + res.qty + " шт";
    if (res.state_blocked) kizState.refreshOnClose = true;
    say($("kizMsg"), res.note || "");
    kizRender();
    if (kizState.canSubmit) $("kizInput").focus();
    else $(total > 1 ? "kizSkip" : "kizClose").focus();
  } catch (e) {
    if (mine !== kizLoad) return;
    $("kizSub").textContent = identity;
    say($("kizMsg"), e.message, "bad");
    $("kizRefresh").hidden = localRow?.marketplace !== "wb";
  }
}

async function openKizQueue(ids, opts) {
  if (kizBusy) return;
  ids = ids.map(Number).filter(Boolean);
  const rows = ids.map((id) => state.asm.find((r) => r.id === id)).filter(Boolean);
  const wbNew = opts && opts.inSupply ? [] : rows.filter((r) => r.marketplace === "wb" && !r.supply).map((r) => r.id);
  if (wbNew.length) {
    let placed;
    try {
      placed = await takeAssembly(wbNew, { kiz: true });
    } catch (e) {
      say($("aMsg"), e.message, "bad");
      return;
    }
    if (!placed) return;
    const alreadyIn = (placed.notes || []).some((n) => String(n).indexOf("Уже в поставке") >= 0);
    if (!(placed.supplies || []).length && !alreadyIn) {
      const notes = (placed.notes || []).join("\n");
      say($("aMsg"), notes || "Задание в поставку не попало, КиЗ внести некуда.", "bad");
      return;
    }
    await loadAsm();
  }
  kizState = { ids, index: 0, id: 0, need: 0, codes: [], products: [], assignments: {}, manual: !!(opts && opts.manual) };
  $("kizModal").classList.add("on");
  await loadKizStep();
}

$("aKiz").onclick = openKizFromPick;
function closeKiz() {
  if (kizBusy) return;
  ++kizLoad;
  kizResetScan();
  $("kizModal").classList.remove("on");
  if (kizState.refreshOnClose) loadAsm().catch((e) => say($("aMsg"), e.message, "bad"));
}
$("kizClose").onclick = closeKiz;
$("kizModal").onclick = (e) => { if (e.target === $("kizModal")) closeKiz(); };
$("kizRemoveRemote").onclick = async () => {
  if (kizBusy || !confirm("Удалить сохранённые КиЗ этого отправления из Ozon? После удаления можно отсканировать правильные коды.")) return;
  kizBusy = true;
  $("kizRemoveRemote").disabled = true;
  try {
    await api("/api/assembly/" + kizState.id + "/kiz/clear", { method: "POST" });
    await loadKizStep();
    await loadAsm();
    say($("kizMsg"), "Удаление из Ozon подтверждено. Можно сканировать правильный код.", "ok");
  } catch (e) { say($("kizMsg"), e.message, "bad"); }
  finally { kizBusy = false; $("kizRemoveRemote").disabled = false; }
};
$("kizClear").onclick = () => { if (kizBusy) return; kizKeyText = ""; kizKeyTraceUsable = true; kizResetScan(); $("kizInput").value = ""; kizState.codes = []; kizState.assignments = {}; say($("kizMsg"), ""); kizRender(); $("kizInput").focus(); };
$("kizProduct").onchange = () => {
  const next = $("kizProduct").value;
  $("kizProduct").value = kizProductSelection;
  if ($("kizInput").value && !kizFlushScan()) { $("kizInput").focus(); return; }
  $("kizProduct").value = next;
  kizProductSelection = next;
  $("kizInput").focus();
};

$("kizInput").onkeydown = (e) => {
  kizTraceEvent(1, e);
  if (kizBusy) { e.preventDefault(); return; }
  // WB Seller supports GS as F8 and Windows Alt+0029 as well as Ctrl+].
  if (e.key === "Alt" && !e.ctrlKey && !e.metaKey) {
    kizAltDigits = "";
    e.preventDefault();
    return;
  }
  if (kizAltDigits !== null && e.altKey && /^Numpad[0-9]$/.test(e.code)) {
    kizAltDigits += e.code.slice(-1);
    e.preventDefault();
    return;
  }
  if (e.key !== "Alt" && !e.altKey) kizAltDigits = null;
  // All printable text and Enter use native editing.
  if (e.key === "F8" || e.key === "\u001d" || (e.ctrlKey && !e.altKey && !e.metaKey && (e.code === "BracketRight" || e.key === "]"))) {
    e.preventDefault();
    const input = $("kizInput");
    input.setRangeText("\u001d", input.selectionStart, input.selectionEnd, "end");
    kizWaitScan();
  }
};
$("kizInput").addEventListener("keyup", (e) => {
  if (e.key !== "Alt") return;
  const digits = kizAltDigits;
  kizAltDigits = null;
  if (!digits || kizBusy) return;
  e.preventDefault();
  const value = Number(digits);
  if (value !== 29 && (value < 32 || value > 126)) {
    say($("kizMsg"), "Неизвестная управляющая последовательность сканера. Код не изменён; проверь ввод.", "bad");
    return;
  }
  const input = $("kizInput");
  input.setRangeText(String.fromCharCode(value), input.selectionStart, input.selectionEnd, "end");
  kizWaitScan();
});
$("kizInput").addEventListener("focus", kizCheckLayout);
$("kizInput").oninput = (e) => {
  kizTraceEvent(3, e, kizExpectedInput == null ? -1 : +($("kizInput").value === kizExpectedInput));
  kizExpectedInput = null;
  // Restart on EVERY native edit, including delayed scanner characters/paste.
  kizWaitScan();
  kizCheckLayout();
};

$("kizList").onclick = (e) => {
  if (kizBusy) return;
  const btn = e.target.closest("button[data-kiz-del]");
  if (!btn) return;
  const removed = kizState.codes.splice(Number(btn.dataset.kizDel), 1);
  removed.forEach((code) => delete kizState.assignments[code]);
  kizRender();
  $("kizInput").focus();
};

// A previously cached page can load the newer script before the next navigation.
if (!$("kizRefresh")) {
  const button = document.createElement("button");
  Object.assign(button, { id: "kizRefresh", type: "button", className: "btn-ghost", hidden: true, textContent: "Обновить статус" });
  $("kizSkip").before(button);
}
$("kizRefresh").onclick = () => { if (!kizBusy) loadKizStep(); };
$("kizSkip").onclick = async () => {
  if (kizBusy) return;
  if (kizState.index < kizState.ids.length - 1) {
    kizState.index += 1;
    await loadKizStep();
    return;
  }
  ++kizLoad;
  kizResetScan();
  $("kizModal").classList.remove("on");
  await loadAsm();
};

let kizBusy = false;
$("kizSend").onclick = async () => {
  if (!kizCheckLayout()) return;
  if (!kizBusy && $("kizInput").value && !kizFlushScan()) return;
  if (kizBusy || !kizState.codes.length || kizState.canSubmit === false) return;
  if (kizState.need && (kizState.codes.length < kizState.need || (!kizState.products.length && kizState.codes.length !== kizState.need))) {
    say($("kizMsg"), "Нужно " + kizState.need + " кодов, сейчас " + kizState.codes.length + ". Досканируй.", "bad");
    $("kizInput").focus();
    return;
  }
  const manualGtin = kizState.marketplace === "wb" && kizState.manualGtin;
  if (manualGtin && !confirm("В карточке WB нет товарного GTIN. Артикул на упаковке совпадает с заданием «" + kizState.article + "»?")) return;
  kizBusy = true;
  ["kizInput", "kizSkip", "kizClear", "kizClose", "kizProduct"].forEach((id) => $(id).disabled = true);
  $("kizSend").disabled = true;
  say($("kizMsg"), "Отправляю на площадку…");
  try {
    const res = await api("/api/assembly/" + kizState.id + "/kiz", {
      method: "POST",
      body: JSON.stringify({ gtin_checked: manualGtin, scan_trace: { version: 146, events: kizTrace }, codes: kizState.codes, assignments: kizState.codes.filter((code) => kizState.assignments[code] != null).map((code) => ({ code, product_id: kizState.assignments[code] })) }),
    });
    const row = state.asm.find((r) => r.id === kizState.id);
    if (res.state === "validation_in_process") {
      kizState.canSubmit = false;
      kizState.refreshOnClose = true;
      $("kizRefresh").hidden = false;
      say($("kizMsg"), (res.notes || []).join(" ") || "Ожидает подтверждения Ozon.");
      return;
    }
    if (row) row.marks = res.sent;
    const btn = document.querySelector('button[data-kiz="' + kizState.id + '"]');
    if (btn) {
      btn.textContent = "КиЗ · " + res.sent;
      btn.classList.add("is-on");
    }
    const notes = (res.notes || []).join(" ");
    if (kizState.marketplace === "wb" && ["pending", "required", "optional"].includes(res.state)) {
      kizState.canSubmit = false;
      kizState.need = 0;
      kizState.refreshOnClose = true;
      $("kizRefresh").hidden = false;
      say($("kizMsg"), notes);
      return;
    }
    const more = kizState.index < kizState.ids.length - 1;
    if (more) {
      say($("kizMsg"), "Коды отправлены." + (notes ? " " + notes : "") + " Следующее задание.", "ok");
      kizState.index += 1;
      await loadKizStep();
      return;
    }
    say($("aMsg"), "Коды отправлены: " + res.sent + (notes ? "\n" + notes : ""), notes ? "" : "ok");
    $("kizModal").classList.remove("on");
    await loadAsm();
  } catch (e) {
    say($("kizMsg"), e.message, "bad");
    if (kizState.marketplace === "wb") {
      $("kizRefresh").hidden = false;
      if (/обнови статус/i.test(e.message)) kizState.canSubmit = false;
    }
  } finally {
    kizBusy = false;
    ["kizInput", "kizSkip", "kizClear", "kizClose", "kizProduct"].forEach((id) => $(id).disabled = false);
    if ($("kizModal").classList.contains("on")) { kizRender(); $("kizInput").focus(); }
  }
};

// поставки WB из выборки, ещё не переданные в доставку
function pickedOpenSupplies() {
  const exts = new Set(state.asm.filter((r) => state.pickedAsm.has(r.id) && r.supply).map((r) => r.supply));
  return (state.asmSupplies || []).filter((s) => exts.has(s.ext_id) && s.state === "open");
}

// «Отгружено» у WB — это передача поставки в доставку, шаг необратимый. У Ozon
// поставок нет, там остаётся складская отметка.
async function asmShipped() {
  const ids = [...state.pickedAsm];
  if (!ids.length) return;
  const supplies = pickedOpenSupplies();
  for (const sup of supplies) {
    const okay = await ask(
      "Передать поставку " + sup.ext_id + " в доставку?",
      (sup.office || "Точка сдачи не выбрана") + ". " + sup.client + " · " + sup.orders + " заданий, " + sup.boxes + " мест."
        + " Шаг необратимый: WB закроет поставку, задания уйдут в «В доставке», добавить в неё больше ничего нельзя."
        + (sup.warn ? "\n\n" + sup.warn : ""),
      "Передать"
    );
    if (!okay) {
      say($("aMsg"), "Отменил: поставка " + sup.ext_id + " осталась на сборке.");
      return;
    }
    try {
      await api("/api/wb/supplies/" + sup.id + "/deliver", { method: "POST", body: JSON.stringify({ confirm: true }) });
      say($("aMsg"), "Поставка " + sup.ext_id + " передана в доставку. Качаю QR…", "ok");
      await downloadXlsx("/api/wb/supplies/" + sup.id + "/qr.pdf", [], "QR_поставки.pdf", "", null, {});
    } catch (e) {
      say($("aMsg"), e.message, "bad");
      await loadAsm();
      return;
    }
  }
  await asmWork("shipped", "shipped", "Отгружено");
}

$("aShipped").onclick = asmShipped;

async function printAsm(mode) {
  const ids = pickedAsmExpanded();
  if (!ids.length) return;
  hidePrintMenu();
  ["aPrint", "aPrintReady"].forEach((id) => { const b = $(id); if (b) b.disabled = true; });
  say($("aMsg"), "Запрашиваю этикетки у площадок…");
  try {
    const res = await downloadXlsx(
      "/api/assembly/labels", ids, "этикетки.pdf", "", null, { mode }
    );
    const pages = res.headers.get("X-Label-Pages") || "?";
    const raw = res.headers.get("X-Label-Notes") || "";
    const notes = raw ? decodeURIComponent(raw) : "";
    printSummary(pages, notes);
  } catch (e) {
    say($("aMsg"), e.message, "bad");
  }
  refreshAsmPick();
}

$("aPrint").onclick = (e) => {
  e.stopPropagation();
  if ($("aPrint").disabled) return;
  $("aPrintMenu").hidden = !$("aPrintMenu").hidden;
};

$("aPrintReady").onclick = (e) => {
  e.stopPropagation();
  if ($("aPrintReady").disabled) return;
  $("aPrintReadyMenu").hidden = !$("aPrintReadyMenu").hidden;
};

$("aPrintMenu").onclick = $("aPrintReadyMenu").onclick = (e) => {
  const btn = e.target.closest("button[data-mode]");
  if (!btn) return;
  printAsm(btn.dataset.mode);
};

document.addEventListener("click", (e) => {
  if (!e.target.closest(".print-wrap")) hidePrintMenu();
});

// лист подбора: отмеченные поставки, а если ни одной нет — вся вкладка.
// PDF A4 открывается сразу, склад шлёт на принтер из окна
$("aPicking").onclick = () => {
  const marked = [...$("aTbl").querySelectorAll("input[data-supbox]:checked")].map((b) => b.dataset.supbox);
  const params = new URLSearchParams(asmQuery(state.asmGroup));
  marked.forEach((ext) => params.append("supply", ext));
  window.open("/api/assembly/picking.pdf?" + params.toString(), "_blank");
  const scope = marked.length === 1
    ? marked[0]
    : marked.length
      ? "отмеченные поставки, " + marked.length
      : "вся вкладка «" + asmGroupLabel() + "»";
  say($("aMsg"), "Лист подбора открыт на печать A4: " + scope + ".", "ok");
};

// недельный отчёт клиенту: артикулы по строкам, дни по столбцам. Период берём
// из фильтра «Принят», контрагент — обязателен, отчёт уходит наружу
$("aWeekly").onclick = () => {
  if (!$("aClient").value) {
    say($("aMsg"), "Выбери контрагента: недельный отчёт собирается по одному.", "bad");
    return;
  }
  const params = new URLSearchParams({
    client_id: $("aClient").value,
    date_from: ($("aSince").value || "").slice(0, 10),
    date_to: ($("aUntil").value || "").slice(0, 10),
  });
  window.location = "/api/shipments/weekly.xlsx?" + params.toString();
  say($("aMsg"), "Отчёт собран за период из фильтра «Принят». Макет таблицы сверь с Димой до отправки клиенту.", "ok");
};

$("aSync").onclick = async () => {
  $("aSync").disabled = true;
  $("aSync").textContent = "Обновляю…";
  try {
    // контрагент из фильтра: обновляем выбранного целиком, а не круг по всем
    const client = $("aClient").value || "";
    const res = await api("/api/shipments/sync", { method: "POST", body: JSON.stringify({ days: 14, client_id: client }) });
    shipSummary(res);
    await loadAsm();
  } catch (e) {
    say($("aMsg"), e.message, "bad");
  }
  $("aSync").disabled = false;
  $("aSync").textContent = "Обновить отправления";
};

// Окно подтверждения для необратимых шагов: сборка на площадке и передача
// поставки в доставку. Обещание разрешается кнопкой, а не ответом сервера.
let askResolve = null;
let askIsNum = false;
let askMin = 0;
let askMax = 200;
let askHoldTimer = 0;
function ask(title, text, okLabel) {
  askIsNum = false;
  $("askNumWrap").hidden = true;
  $("askTitle").textContent = title;
  $("askText").textContent = text || "";
  $("askText").hidden = !text;
  $("askYes").textContent = okLabel || "Подтверждаю";
  $("askModal").classList.add("on");
  return new Promise((resolve) => { askResolve = resolve; });
}

function askNumValue() {
  const raw = String($("askNum").value || "").replace(/\D/g, "");
  return raw === "" ? NaN : Number(raw);
}

function setAskNum(n, loose) {
  if (!Number.isFinite(n)) {
    if (loose) { $("askNum").value = ""; refreshAskStepper(); return; }
    n = askMin;
  }
  n = Math.max(askMin, Math.min(askMax, Math.round(n)));
  $("askNum").value = String(n);
  refreshAskStepper();
}

function refreshAskStepper() {
  const n = askNumValue();
  $("askNumMinus").disabled = Number.isFinite(n) ? n <= askMin : false;
  $("askNumPlus").disabled = Number.isFinite(n) ? n >= askMax : false;
}

function stepAskNum(dir) {
  const n = askNumValue();
  setAskNum((Number.isFinite(n) ? n : askMin) + dir);
}

function holdAskNum(dir, ev) {
  ev.preventDefault();
  stopAskHold();
  stepAskNum(dir);
  askHoldTimer = setTimeout(() => {
    askHoldTimer = setInterval(() => stepAskNum(dir), 80);
  }, 380);
}

function stopAskHold() {
  clearTimeout(askHoldTimer);
  clearInterval(askHoldTimer);
  askHoldTimer = 0;
}

// то же окно, но с числом: «сколько коробов» спрашивается ровно здесь, на
// «Собрано», как договорились с Сергеем. Клавиатуру сами не открываем:
// на складе тыкают +/−, число набирают только если тапнули в поле.
function askNumber(title, text, okLabel, value, minVal, maxVal) {
  const promise = ask(title, text, okLabel);
  askIsNum = true;
  askMin = minVal == null ? 0 : Number(minVal);
  askMax = maxVal == null ? 200 : Number(maxVal);
  if (askMax < askMin) askMax = askMin;
  $("askNumWrap").hidden = false;
  setAskNum(value == null ? askMin : Number(value));
  return promise;
}

function askDone(answer) {
  stopAskHold();
  $("askModal").classList.remove("on");
  $("askNumWrap").hidden = true;
  if (askIsNum && answer) setAskNum(askNumValue());
  const value = answer && askIsNum ? Math.max(askMin, Number($("askNum").value) || 0) : answer;
  if (askResolve) askResolve(value);
  askResolve = null;
  askIsNum = false;
}
$("askYes").onclick = () => askDone(true);
$("askNo").onclick = () => askDone(false);
$("askNum").onkeydown = (e) => {
  if (e.key === "Enter") { e.preventDefault(); askDone(true); }
  if (e.key === "ArrowUp") { e.preventDefault(); stepAskNum(1); }
  if (e.key === "ArrowDown") { e.preventDefault(); stepAskNum(-1); }
};
$("askNum").oninput = () => {
  const raw = String($("askNum").value || "").replace(/\D/g, "");
  $("askNum").value = raw;
  refreshAskStepper();
};
$("askNum").onblur = () => { if (askIsNum) setAskNum(askNumValue()); };
$("askNumMinus").onpointerdown = (e) => holdAskNum(-1, e);
$("askNumPlus").onpointerdown = (e) => holdAskNum(1, e);
["pointerup", "pointercancel", "pointerleave"].forEach((ev) => {
  $("askNumMinus").addEventListener(ev, stopAskHold);
  $("askNumPlus").addEventListener(ev, stopAskHold);
});
$("askModal").onclick = (e) => { if (e.target === $("askModal")) askDone(false); };


// поставки WB: грузоместа, QR коробов, передача в доставку

$("wbClose").onclick = () => $("wbModal").classList.remove("on");
$("wbModal").onclick = (e) => { if (e.target === $("wbModal")) $("wbModal").classList.remove("on"); };

function openWb(id) {
  if (!id) return;
  if (state.wbSupply !== Number(id)) state.wbQuery = "";
  state.wbSupply = Number(id);
  state.wbPicked = new Set();
  $("wbTitle").textContent = "Поставка";
  $("wbSub").textContent = "Открываю…";
  $("wbHeadPill").hidden = true;
  $("wbDetail").innerHTML = "";
  $("wbModal").classList.add("on");
  loadWbDetail(state.wbSupply).catch((e) => say($("wbMsg"), e.message, "bad"));
}

let wbDetailLoad = 0;
async function loadWbDetail(id) {
  const mine = ++wbDetailLoad;
  const res = await api("/api/wb/supplies/" + id);
  if (mine !== wbDetailLoad || Number(id) !== state.wbSupply) return;
  state.wbDetail = res;
  const open = res.supply.state === "open";
  // адрес сдачи не угадываем: точку ПВЗ выбирают в ЛК, и пока её нет — так и пишем
  const dest = res.supply.office || "точка сдачи не выбрана";
  const boxes = res.boxes.map((b) => `<button type="button" class="wb-box${b.id === state.wbBox ? " is-on" : ""}" data-box="${b.id}">
      <b>${esc(b.ext_id)}</b>
      ${open ? `<i data-boxdrop="${b.id}" title="Удалить короб">×</i>` : ""}
    </button>`).join("");
  const canPrint = !!(res.rows.length || res.boxes.length);
  const printWrap = `<div class="print-wrap">
            <button class="btn-ghost" id="wbPrint" type="button"${canPrint ? "" : " disabled"}>Печать</button>
            <div class="print-menu" id="wbPrintMenu" hidden>
              <button type="button" data-mode="posting">Заказ</button>
              <button type="button" data-mode="product">Товар</button>
              <button type="button" data-mode="box">Короб</button>
              <button type="button" data-mode="both">Заказ + товар</button>
              <button type="button" data-mode="posting_box">Заказ + короба</button>
              <button type="button" data-mode="posting_product_box">Заказ + товар + короб</button>
            </div>
          </div>`;
  const dropoff = `<section class="wb-sec wb-sec-dest">
      <div class="wb-sec-h">
        <h4>Куда везти</h4>
        <div class="wb-sec-acts">
          ${open ? `<button class="btn-ghost" id="wbRefresh" type="button">Обновить с площадки</button>` : ""}
          ${open ? `<button class="btn-ghost" id="wbPointBtn" type="button">${res.supply.point_id ? "Сменить точку" : "Выбрать точку"}</button>` : ""}
        </div>
      </div>
      <div class="wb-dest">
        <b>${esc(dest)}</b>
        ${res.supply.shipping_dt ? `<span>отгрузка ${esc(res.supply.shipping_dt)}</span>` : ""}
      </div>
      <div class="wb-points" id="wbPoints" hidden></div>
    </section>`;
  $("wbTitle").textContent = res.supply.ext_id;
  $("wbSub").textContent = [res.supply.client, dest, res.rows.length + " зак.", res.boxes.length + " кор."].filter(Boolean).join(" · ");
  const pill = $("wbHeadPill");
  pill.hidden = false;
  pill.className = "wb-pill " + res.supply.state;
  pill.textContent = wbSupplyPill(res.supply);
  $("wbDetail").innerHTML = `
    ${dropoff}
    <section class="wb-sec">
      <div class="wb-sec-h">
        <h4>Короба</h4>
        <div class="wb-sec-acts">
          ${open ? `<button class="btn-ghost" id="wbNewBox" type="button">Добавить короб</button>` : ""}
        </div>
      </div>
      <div class="wb-boxes">${boxes || `<div class="wb-empty">Коробов нет. Добавь столько, сколько собрал — на каждый печатается QR.</div>`}</div>
    </section>
    <section class="wb-sec wb-sec-orders">
      <div class="wb-sec-h">
        <h4 id="wbOrdersTitle">Заказы</h4>
        <div class="wb-sec-acts">
          <input id="wbQuery" type="search" class="wb-query" placeholder="артикул, задание, название" value="${esc(state.wbQuery || "")}">
        </div>
      </div>
      <div class="tbl-wrap wb-rows">
        <table class="tbl" id="wbTbl">
          <thead><tr><th class="pick"><input type="checkbox" id="wbAll" title="Выбрать все видимые"></th><th class="ph"></th><th>Задание</th><th>Артикул</th><th>Наименование</th></tr></thead>
          <tbody></tbody>
        </table>
      </div>
    </section>
    <div class="wb-foot">
      ${open ? `<button class="btn wb-deliver" id="wbDeliver" type="button">На отгрузку</button>` : `<span></span>`}
      <div class="wb-foot-actions">
        <button class="btn-ghost" id="wbKiz" type="button"${!open || !res.rows.length ? " disabled" : ""}>Сканировать КиЗ</button>
        ${printWrap}
      </div>
    </div>`;
  bindWbDetail();
  renderWbRows();
}

function wbRowHits(r) {
  const q = String(state.wbQuery || "").trim().toLowerCase();
  if (!q) return true;
  return [r.ext_id, r.article, r.name, r.box].some((v) => String(v || "").toLowerCase().includes(q));
}

function wbVisibleRows() {
  return ((state.wbDetail && state.wbDetail.rows) || []).filter(wbRowHits);
}

function wbOrderRowsHtml() {
  const all = (state.wbDetail && state.wbDetail.rows) || [];
  if (!all.length) {
    return `<tr><td colspan="5" class="empty">Пусто. Задания попадают сюда кнопкой «Взять в сборку».</td></tr>`;
  }
  const rows = wbVisibleRows();
  if (!rows.length) {
    return `<tr><td colspan="5" class="empty">Нет заданий по запросу «${esc(state.wbQuery)}».</td></tr>`;
  }
  return rows.map((r) => `<tr>
                <td class="pick"><input type="checkbox" data-wbrow="${r.id}" title="Печать этого задания"${state.wbPicked.has(r.id) ? " checked" : ""}></td>
                <td class="ph">${r.image ? `<img src="${esc(r.image)}" alt="" loading="lazy" title="увеличить">` : `<span class="noph"></span>`}</td>
                <td class="ext">${esc(r.ext_id)}</td>
                <td class="artq"><b>${num(r.qty, 0)}</b> · ${r.article ? `<button type="button" class="artlink" data-wbart="${esc(r.article)}" title="Отфильтровать этот артикул">${esc(r.article)}</button>` : "—"}</td>
                <td class="nm" title="${esc(r.name)}">${esc(r.name || "—")}</td>
              </tr>`).join("");
}

function renderWbRows() {
  const tbl = $("wbTbl");
  if (!tbl) return;
  tbl.querySelector("tbody").innerHTML = wbOrderRowsHtml();
  const vis = wbVisibleRows();
  const all = $("wbAll");
  if (all) all.disabled = !vis.length;
  const title = $("wbOrdersTitle");
  if (title) {
    const total = ((state.wbDetail && state.wbDetail.rows) || []).length;
    title.textContent = !total || vis.length === total ? "Заказы" : "Заказы · " + vis.length + " из " + total;
  }
  syncWbAll();
}

function syncWbAll() {
  const all = $("wbAll");
  if (!all) return;
  const vis = wbVisibleRows();
  const n = vis.length;
  const picked = vis.filter((r) => state.wbPicked.has(r.id)).length;
  all.checked = n > 0 && picked === n;
  all.indeterminate = picked > 0 && picked < n;
}

function wbPrintTarget() {
  const picked = [...state.wbPicked];
  if (picked.length) return picked;
  return wbVisibleRows().map((r) => r.id);
}

async function printWbBoxes() {
  const id = state.wbSupply;
  const boxes = (state.wbDetail && state.wbDetail.boxes) || [];
  const ids = state.wbBox ? [state.wbBox] : boxes.map((b) => b.id);
  if (!ids.length) {
    say($("wbMsg"), "Сначала добавь короб.", "bad");
    return;
  }
  say($("wbMsg"), "Запрашиваю QR коробов…");
  try {
    const res = await downloadXlsx("/api/wb/supplies/" + id + "/boxes.pdf", [], "QR_коробов.pdf", "", null, { box_ids: ids });
    const pages = res.headers.get("X-Label-Pages") || String(ids.length);
    const raw = res.headers.get("X-Label-Notes") || "";
    const notes = raw ? decodeURIComponent(raw) : "";
    printSummary(pages, notes, "QR коробов готов");
  } catch (e) {
    say($("wbMsg"), e.message, "bad");
  }
}

async function printWb(mode) {
  const id = state.wbSupply;
  const ids = wbPrintTarget();
  const boxIds = state.wbBox ? [state.wbBox] : ((state.wbDetail && state.wbDetail.boxes) || []).map((b) => b.id);
  hidePrintMenu();
  if (mode === "box") {
    await printWbBoxes();
    return;
  }
  if (!ids.length) {
    say($("wbMsg"), "В поставке нет заданий.", "bad");
    return;
  }
  say($("wbMsg"), "Запрашиваю этикетки…");
  try {
    const res = await downloadXlsx(
      "/api/wb/supplies/" + id + "/labels",
      ids,
      "этикетки_поставка.pdf",
      "",
      null,
      { mode, box_ids: boxIds }
    );
    const pages = res.headers.get("X-Label-Pages") || "?";
    const raw = res.headers.get("X-Label-Notes") || "";
    const notes = raw ? decodeURIComponent(raw) : "";
    printSummary(pages, notes);
  } catch (e) {
    say($("wbMsg"), e.message, "bad");
  }
}

// выбор точки сдачи: поле поиска живёт само по себе, на каждую букву
// пересобирается только список. Иначе фокус сбрасывается и кажется, что
// страница обновилась. За площадкой идём только кнопкой «Обновить справочник».
let wbPointLoad = 0;

function ensureWbPointChrome() {
  const box = $("wbPoints");
  if (!box || box.dataset.chrome === "1") return;
  box.dataset.chrome = "1";
  box.innerHTML = `<div class="wb-points-h">
      <input id="wbPointCity" class="wb-query" value="${esc(state.wbPointCity || "")}" placeholder="город" autocomplete="off">
      <input id="wbPointQ" type="text" class="wb-query" value="${esc(state.wbPointQuery || "")}" placeholder="улица, дом, номер точки" autocomplete="off">
      <button class="btn-ghost" id="wbPointRefresh" type="button">Обновить справочник</button>
    </div>
    <label class="wb-point-keep"><input type="checkbox" id="wbPointKeep" checked> запомнить точку для этого контрагента</label>
    <div class="wb-points-list" id="wbPointList"></div>`;
  $("wbPointCity").onchange = () => {
    state.wbPointCity = $("wbPointCity").value;
    loadWbPoints({ city: $("wbPointCity").value, query: state.wbPointQuery || "" });
  };
  $("wbPointQ").oninput = () => {
    state.wbPointQuery = $("wbPointQ").value;
    clearTimeout(state.wbPointTimer);
    state.wbPointTimer = setTimeout(() => loadWbPoints({ query: $("wbPointQ").value }), 250);
  };
  $("wbPointQ").onkeydown = (e) => { if (e.key === "Enter") e.preventDefault(); };
  $("wbPointRefresh").onclick = () => loadWbPoints({ refresh: true });
}

function paintWbPointList(points) {
  const list = $("wbPointList");
  if (!list) return;
  const supply = (state.wbDetail || {}).supply || {};
  list.innerHTML = points.length
    ? points.map((p) => `<button type="button" class="wb-point${String(p.id) === String(supply.point_id) ? " is-on" : ""}" data-point="${p.id}">
          <b>${esc(p.address)}</b>
          <i>${p.kind === "pp" ? "ПВЗ" : p.kind === "sc" ? "СЦ" : "склад"} · ${p.id}</i>
        </button>`).join("")
    : `<div class="wb-empty">Точек не нашёл. Проверь город или обнови справочник.</div>`;
  list.querySelectorAll("button[data-point]").forEach((btn) => {
    btn.onclick = () => pickWbPoint(btn.dataset.point);
  });
}

async function loadWbPoints(opts) {
  const box = $("wbPoints");
  if (!box) return;
  ensureWbPointChrome();
  const mine = ++wbPointLoad;
  const supply = (state.wbDetail || {}).supply || {};
  const params = new URLSearchParams({
    client_id: supply.client_id || 0,
    city: (opts && opts.city) || state.wbPointCity || "",
    q: (opts && opts.query !== undefined) ? opts.query : (state.wbPointQuery || ""),
  });
  if (opts && opts.refresh) params.set("refresh", "1");
  const list = $("wbPointList");
  if (list && opts && opts.refresh) list.innerHTML = `<div class="wb-empty">Обновляю справочник…</div>`;
  let res;
  try {
    res = await api("/api/wb/shipping-points?" + params.toString());
  } catch (e) {
    if (mine !== wbPointLoad) return;
    if (list) list.innerHTML = `<div class="wb-empty">${esc(e.message)}</div>`;
    return;
  }
  if (mine !== wbPointLoad) return;
  box.dataset.loaded = "1";
  state.wbPointCity = res.city;
  const city = $("wbPointCity");
  if (city && document.activeElement !== city) city.value = res.city || "";
  paintWbPointList(res.points || []);
}

async function pickWbPoint(pointId) {
  const id = state.wbSupply;
  const keep = $("wbPointKeep");
  const list = $("wbPointList");
  const buttons = list ? [...list.querySelectorAll("button[data-point]")] : [];
  buttons.forEach((btn) => {
    const on = String(btn.dataset.point) === String(pointId);
    btn.classList.toggle("is-on", on);
    btn.classList.remove("is-bad");
    btn.disabled = true;
    if (!on) return;
    let mark = btn.querySelector(".wb-point-state");
    if (!mark) {
      mark = document.createElement("i");
      mark.className = "wb-point-state";
      btn.appendChild(mark);
    }
    mark.textContent = "Ставлю…";
  });
  try {
    const res = await api("/api/wb/supplies/" + id + "/dropoff", {
      method: "POST",
      body: JSON.stringify({ point_id: Number(pointId), remember: !!(keep && keep.checked) }),
    });
    const label = res.office || res.address || String(pointId);
    const chosen = buttons.find((btn) => String(btn.dataset.point) === String(pointId));
    const mark = chosen && chosen.querySelector(".wb-point-state");
    if (mark) mark.textContent = "Выбрано";
    toast("Точка сдачи: " + label + ".", "ok");
    await new Promise((resolve) => setTimeout(resolve, 700));
    await loadWbDetail(id);
    await loadAsm();
  } catch (e) {
    buttons.forEach((btn) => {
      btn.disabled = false;
      btn.classList.remove("is-on");
    });
    const chosen = buttons.find((btn) => String(btn.dataset.point) === String(pointId));
    if (chosen) {
      chosen.classList.add("is-bad");
      const mark = chosen.querySelector(".wb-point-state");
      if (mark) mark.textContent = e.message;
    }
  }
}

function bindWbDetail() {
  const id = state.wbSupply;
  const guard = async (fn, busy) => {
    say($("wbMsg"), busy);
    try { await fn(); } catch (e) { say($("wbMsg"), e.message, "bad"); }
  };
  const q = $("wbQuery");
  if (q) q.oninput = () => {
    state.wbQuery = q.value;
    renderWbRows();
  };
  const rf = $("wbRefresh");
  if (rf) rf.onclick = async () => {
    await guard(async () => {
      const res = await api("/api/wb/supplies/" + id + "/refresh", { method: "POST" });
      await loadWbDetail(id);
      await loadAsm();
      say($("wbMsg"), res.warn || ("Точка сдачи: " + (res.office || "не выбрана") + "."), res.warn ? "warn" : "ok");
    }, "Читаю поставку с площадки…");
  };
  const pb = $("wbPointBtn");
  if (pb) pb.onclick = async () => {
    const box = $("wbPoints");
    if (!box) return;
    box.hidden = !box.hidden;
    if (!box.hidden && !box.dataset.loaded) await loadWbPoints();
  };
  const nb = $("wbNewBox");
  if (nb) nb.onclick = async () => {
    const have = ((state.wbDetail && state.wbDetail.boxes) || []).length;
    const orders = ((state.wbDetail && state.wbDetail.rows) || []).length;
    const limit = wbBoxLimit(orders);
    const left = Math.max(0, limit - have);
    const answer = await askNumber(
      "Сколько коробов добавить?",
      "",
      "Добавить",
      left ? 1 : 0,
      left ? 1 : 0,
      left
    );
    if (answer === false || !Number(answer)) return;
    await guard(async () => {
      const res = await api("/api/wb/supplies/" + id + "/boxes", { method: "POST", body: JSON.stringify({ amount: Number(answer) }) });
      say($("wbMsg"), "Короба: " + (res.boxes || []).join(", ") + ".", "ok");
      await loadWbDetail(id);
    }, "Добавляю короба…");
  };
  const pr = $("wbPrint");
  if (pr) pr.onclick = (e) => {
    e.stopPropagation();
    if (pr.disabled) return;
    const menu = $("wbPrintMenu");
    if (menu) menu.hidden = !menu.hidden;
  };
  const kz = $("wbKiz");
  if (kz) kz.onclick = () => {
    const rows = (state.wbDetail && state.wbDetail.rows) || [];
    const ids = rows.map((r) => Number(r.id)).filter(Boolean);
    if (!ids.length) return;
    openKizQueue(ids, { inSupply: true }).catch((e) => say($("wbMsg"), e.message, "bad"));
  };
  const menu = $("wbPrintMenu");
  if (menu) menu.onclick = (e) => {
    const btn = e.target.closest("button[data-mode]");
    if (!btn) return;
    printWb(btn.dataset.mode);
  };
  const dv = $("wbDeliver");
  if (dv) dv.onclick = async () => {
    let pre;
    try {
      pre = await api("/api/wb/supplies/" + id + "/preflight");
    } catch (e) {
      say($("wbMsg"), e.message, "bad");
      return;
    }
    // точку сдачи preflight перечитывает с площадки: после закрытия её не поменять
    if (pre.kiz) {
      say($("wbMsg"), pre.kiz, "bad");
      return;
    }
    const okay = await ask(
      "Отправить поставку на отгрузку?",
      (pre.office ? pre.office + ". " : "") + pre.ext_id + " · " + pre.client
        + ". В поставке " + pre.orders + " заданий и " + pre.boxes + " грузомест."
        + " WB закроет поставку, добавить в неё больше ничего нельзя. Поставка уйдёт во вкладку «Ожидают отгрузки»."
        + (pre.warn ? "\n\n" + pre.warn : ""),
      "На отгрузку"
    );
    if (!okay) return;
    await guard(async () => {
      const res = await api("/api/wb/supplies/" + id + "/deliver", { method: "POST", body: JSON.stringify({ confirm: true }) });
      await loadWbDetail(id);
      await loadAsm();
      say($("wbMsg"), res.warn || ("Поставка на отгрузке: " + (res.office || "точка не выбрана") + "."), res.warn ? "warn" : "ok");
    }, "Отправляю на отгрузку…");
  };
  const wrap = $("wbDetail");
  wrap.onclick = async (e) => {
    const pic = e.target.closest("td.ph img");
    if (pic) {
      e.stopPropagation();
      openPhoto(pic.src);
      return;
    }
    const drop = e.target.closest("[data-boxdrop]");
    if (drop) {
      e.stopPropagation();
      const card = drop.closest(".wb-box");
      const label = card && card.querySelector("b") ? card.querySelector("b").textContent : "этот короб";
      const inside = card && card.querySelector("span") ? card.querySelector("span").textContent : "";
      const okay = await ask(
        "Удалить короб " + label + "?",
        "WB снимет грузоместо с поставки" + (inside ? " (" + inside + ")" : "") + ". Если QR уже напечатан и наклеен — он больше не действует, нужен новый короб."
        + " Пока поставка на сборке, это обратимо: короб можно завести снова.",
        "Удалить"
      );
      if (!okay) return;
      guard(async () => {
        await api("/api/wb/boxes/" + drop.dataset.boxdrop, { method: "DELETE" });
        if (state.wbBox === Number(drop.dataset.boxdrop)) state.wbBox = 0;
        say($("wbMsg"), "Короб " + label + " удалён у WB.", "ok");
        await loadWbDetail(id);
      }, "Удаляю короб у WB…");
      return;
    }
    const box = e.target.closest(".wb-box[data-box]");
    if (box) {
      state.wbBox = state.wbBox === Number(box.dataset.box) ? 0 : Number(box.dataset.box);
      wrap.querySelectorAll(".wb-box").forEach((el) => el.classList.toggle("is-on", el === box && !!state.wbBox));
      return;
    }
    const art = e.target.closest("button[data-wbart]");
    if (art) {
      const val = art.dataset.wbart;
      state.wbQuery = state.wbQuery === val ? "" : val;
      const inp = $("wbQuery");
      if (inp) inp.value = state.wbQuery;
      renderWbRows();
      return;
    }
    const all = e.target.closest("#wbAll");
    if (all) {
      const vis = wbVisibleRows();
      if (all.checked) vis.forEach((r) => state.wbPicked.add(r.id));
      else vis.forEach((r) => state.wbPicked.delete(r.id));
      wrap.querySelectorAll("input[data-wbrow]").forEach((b) => { b.checked = state.wbPicked.has(Number(b.dataset.wbrow)); });
      return;
    }
    const cb = e.target.closest("input[data-wbrow]");
    if (cb) {
      const rid = Number(cb.dataset.wbrow);
      if (cb.checked) state.wbPicked.add(rid); else state.wbPicked.delete(rid);
      syncWbAll();
    }
  };
  syncWbAll();
}

async function downloadXlsx(url, ids, fallback, okText, msgEl, extra) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(Object.assign({ ids }, extra || {})),
  });
  if (!res.ok) {
    let data = {};
    try { data = await res.json(); } catch (e) {}
    throw new Error(data.detail || ("ошибка " + res.status));
  }
  await saveDownload(res, fallback);
  if (msgEl) say(msgEl, okText, "ok");
  return res;
}

async function saveDownload(res, fallback, downloadUrl) {
  const blob = downloadUrl ? null : await res.blob();
  const a = document.createElement("a");
  const cd = res.headers.get("Content-Disposition") || "";
  const m = /filename\*=UTF-8''([^;]+)/.exec(cd);
  a.download = m ? decodeURIComponent(m[1]) : fallback;
  a.href = downloadUrl || URL.createObjectURL(blob);
  document.body.appendChild(a);
  a.click();
  a.remove();
  if (!downloadUrl) {
    const objectUrl = a.href;
    setTimeout(() => URL.revokeObjectURL(objectUrl), 60000);
  }
}

async function downloadInvoice(id) {
  const url = "/api/invoices/" + id + "/document.xlsx";
  const res = await fetch(url);
  if (!res.ok) {
    let data = {};
    try { data = await res.json(); } catch (e) {}
    throw new Error(data.detail || ("Не удалось скачать Excel (HTTP " + res.status + ")"));
  }
  // Обычный URL поддерживает штатную загрузку в браузерах и встроенных WebView.
  await saveDownload(res, "СЧЕТ.xlsx", url);
}

$("shExport").onclick = async () => {
  $("shExport").disabled = true;
  try {
    await downloadXlsx("/api/shipments/marks.xlsx", [...state.pickedAsm], "коды_маркировки.xlsx", "Файл с кодами скачан.", $("aMsg"));
  } catch (e) {
    say($("aMsg"), e.message, "bad");
  }
  refreshAsmPick();
};
$("shReport").onclick = async () => {
  $("shReport").disabled = true;
  try {
    await downloadXlsx("/api/shipments/report.xlsx", [...state.pickedAsm], "отгрузки.xlsx", "Отчёт по отгрузкам скачан.", $("aMsg"));
  } catch (e) {
    say($("aMsg"), e.message, "bad");
  }
  refreshAsmPick();
};
$("shMs").onclick = () => {
  const urls = [...new Set(state.ships.filter((r) => state.pickedShip.has(r.id) && r.ms_url).map((r) => r.ms_url))];
  if (!urls.length) {
    say($("shMsg"), "У выбранных нет заказа в МойСклад. Сначала подтяни заказы.", "bad");
    return;
  }
  urls.forEach((url) => window.open(url, "_blank", "noopener"));
  say($("shMsg"), "Открыл " + urls.length + " заказ" + (urls.length === 1 ? "" : urls.length < 5 ? "а" : "ов") + " в МойСклад — печать оттуда.", "ok");
};

function openBills() {
  $("billsModal").classList.add("on");
  loadBills().catch((e) => say($("bMsg"), e.message, "bad"));
}
function closeBills() {
  $("billsModal").classList.remove("on");
}
$("billsClose").onclick = closeBills;
$("billsModal").onclick = (e) => { if (e.target === $("billsModal")) closeBills(); };

async function loadBills() {
  const res = await api("/api/invoices?client_id=" + encodeURIComponent($("sClient").value || "0"));
  const body = $("bTbl").querySelector("tbody");
  if (!res.rows.length) {
    body.innerHTML = `<tr><td colspan="10" class="empty">Счетов этого контрагента пока нет.</td></tr>`;
    return;
  }
  body.innerHTML = res.rows.map((r) => `<tr class="clickable" data-bill="${r.id}">
    <td>${esc(r.number)}</td><td>${esc(r.client)}</td><td>${esc(r.period)}</td><td>${esc(r.created)}</td>
    <td class="num money">${num(r.total)}</td>
    <td class="num">${r.paid == null ? "—" : num(r.paid)}</td>
    <td class="num">${r.due == null ? "—" : num(r.due)}</td>
    <td>${esc(r.payment_status)}${r.error ? `<div class="msg bad">${esc(r.error)}</div>` : ""}</td>
    <td>${r.checked_at ? esc(ruDay(r.checked_at) + " " + r.checked_at.slice(11,16)) : "Не проверено"}</td><td>${esc(r.author)}</td>
  </tr>`).join("");
}

$("bSync").onclick = async () => {
  $("bSync").disabled = true;
  say($("bMsg"), "Проверяю суммы и оплаты в МойСклад…");
  try {
    const r = await api("/api/invoices/sync", {method:"POST", body:JSON.stringify({client_id:$("sClient").value || 0})});
    say($("bMsg"), r.ok ? `Проверено счетов: ${r.checked}. Ошибок: ${r.errors}.` : r.msg, r.errors || !r.ok ? "bad" : "ok");
    await loadBills();
  } catch (e) { say($("bMsg"), e.message, "bad"); }
  finally { $("bSync").disabled = false; }
};

function closeBillDetail() {
  $("billDetail").classList.remove("on");
}

async function openBillDetail(id) {
  const res = await api("/api/invoices/" + id);
  const inv = res.invoice;
  $("bdTitle").textContent = "Счёт " + (inv.number || "#" + inv.id);
  $("bdSub").textContent = [inv.client, "услуги за " + inv.period, inv.created, inv.author ? "выставил " + inv.author : ""].filter(Boolean).join(" · ");
  $("bdExport").onclick = () => { window.location = "/api/invoices/" + inv.id + "/report.xlsx"; };
  $("bdInvoice").onclick = async () => {
    $("bdInvoice").disabled = true;
    try {
      await downloadInvoice(inv.id);
    } catch (err) {
      say($("bdPayment"), err.message, "bad");
    } finally {
      $("bdInvoice").disabled = false;
    }
  };
  $("bdMs").href = "https://online.moysklad.ru/app/#invoiceout/edit?id=" + encodeURIComponent(inv.ms_id);
  $("bdPayment").textContent = inv.payment_status + (inv.paid == null ? "" : " · оплачено " + num(inv.paid) + " ₽ · осталось " + num(inv.due) + " ₽") + (inv.error ? " · " + inv.error : "");
  $("bdIntake").innerHTML = num(inv.intake) + " <small>₽</small>";
  $("bdLiterDays").textContent = num(inv.liter_days, 1);
  $("bdStorage").innerHTML = num(inv.storage) + " <small>₽</small>";
  $("bdPick").innerHTML = num(inv.pick) + " <small>₽</small>";
  $("bdTotal").innerHTML = num(inv.total) + " <small>₽</small>";
  const body = $("bdTbl").querySelector("tbody");
  if (!res.positions.length) {
    body.innerHTML = `<tr><td colspan="9" class="empty">Позиции счёта не сохранились.</td></tr>`;
  } else {
    body.innerHTML = res.positions.map((r) => `<tr>
      <td class="code">${esc(r.article)}</td>
      <td class="name">${esc(r.name)}</td>
      <td>${esc(r.period)}</td>
      <td class="num">${num(r.days, 0)}</td>
      <td class="num">${num(r.liter_days, 1)}</td>
      <td class="num">${num(r.storage, 2)}</td>
      <td class="num">${num(r.intake, 2)}</td>
      <td class="num">${num(r.pick, 2)}</td>
      <td class="num money">${num(r.total)}</td>
    </tr>`).join("");
  }
  $("billDetail").classList.add("on");
}

$("bTbl").onclick = (e) => {
  const row = e.target.closest("tr[data-bill]");
  if (!row) return;
  openBillDetail(row.dataset.bill).catch((err) => say($("sMsg"), err.message, "bad"));
};
$("bdClose").onclick = closeBillDetail;
$("billDetail").onclick = (e) => { if (e.target === $("billDetail")) closeBillDetail(); };

// календарь хранения

function calQuery() {
  const params = new URLSearchParams();
  if ($("sClient").value) params.set("client_id", $("sClient").value);
  if ($("sQuery").value.trim()) params.set("q", $("sQuery").value.trim());
  if ($("calFrom").value) params.set("date_from", $("calFrom").value);
  if ($("calTo").value) params.set("date_to", $("calTo").value);
  return params.toString();
}

function openCalendar() {
  if (!$("calTo").value) {
    const to = $("sTo").value ? new Date($("sTo").value) : new Date();
    const from = new Date(to);
    from.setDate(from.getDate() - 13);
    $("calFrom").value = isoDay(from);
    $("calTo").value = isoDay(to);
  }
  $("calModal").classList.add("on");
  loadCalendar();
}

async function loadCalendar() {
  say($("calMsg"), "Считаю дни…");
  try {
    const res = await api("/api/calendar?" + calQuery());
    const head = $("calTbl").querySelector("thead tr");
    const body = $("calTbl").querySelector("tbody");
    const foot = $("calTbl").querySelector("tfoot tr");
    head.innerHTML = `<th class="cal-side">Позиция</th><th class="num">Ставка хранения, ₽/л/сутки</th><th class="num">Итого, ₽</th>`
      + res.days.map((d) => `<th class="num cal-day">${d.slice(8, 10)}.${d.slice(5, 7)}</th>`).join("");
    if (!res.rows.length) {
      body.innerHTML = `<tr><td colspan="${res.days.length + 3}" class="empty">За период нет позиций на складе.</td></tr>`;
      foot.innerHTML = "";
      say($("calMsg"), "");
      return;
    }
    body.innerHTML = res.rows.map((r) => `<tr>
      <td class="cal-side"><b>${esc(r.article)}</b><span>${esc(r.name)}</span><span>${esc(r.client)} · ${num(r.liters, 3)} л</span></td>
      <td class="num">${num(r.rate)}</td>
      <td class="num money">${num(r.sum)}</td>
      ${r.cells.map((c) => c.qty === null
        ? `<td class="num cal-cell muted">—</td>`
        : `<td class="num cal-cell${c.ship ? " cal-ship" : ""}" title="${num(c.qty, 0)} шт · ${num(c.sum)} ₽${c.ship ? " · уехало " + num(c.ship, 0) : ""}">${num(c.qty, 0)}</td>`).join("")}
    </tr>`).join("");
    foot.innerHTML = `<td class="cal-side"><b>Итого за день, ₽</b></td><td></td><td class="num money gold">${num(res.total)}</td>`
      + res.per_day.map((d) => `<td class="num cal-cell" title="уехало ${num(d.ship, 0)} шт">${num(d.sum, 0)}</td>`).join("");
    say($("calMsg"), "");
  } catch (e) {
    say($("calMsg"), e.message, "bad");
  }
}

$("calClose").onclick = () => $("calModal").classList.remove("on");
$("calModal").onclick = (e) => { if (e.target === $("calModal")) $("calModal").classList.remove("on"); };
$("calFrom").onchange = $("calTo").onchange = () => loadCalendar();
$("calExport").onclick = () => { window.location = "/api/calendar.xlsx?" + calQuery(); };

function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  localStorage.setItem("bg-theme", theme);
  const btn = $("themeToggle");
  if (!btn) return;
  const dark = theme === "dark";
  btn.setAttribute("aria-checked", dark ? "true" : "false");
  btn.setAttribute("aria-label", dark ? "Тёмная тема" : "Светлая тема");
}
applyTheme(localStorage.getItem("bg-theme") || "light");
$("themeToggle").onclick = () => {
  applyTheme(document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark");
};

(function () {
  let active = null;
  const reset = (el) => {
    el.style.setProperty("--rx", "0deg");
    el.style.setProperty("--ry", "0deg");
    el.style.setProperty("--ty", "0px");
    el.classList.remove("tilt-active");
  };
  document.addEventListener("pointermove", (e) => {
    const card = e.target.closest(".tilt");
    if (!card) { if (active) { reset(active); active = null; } return; }
    if (card !== active) { if (active) reset(active); active = card; card.classList.add("tilt-active"); }
    const r = card.getBoundingClientRect();
    const px = (e.clientX - r.left) / r.width;
    const py = (e.clientY - r.top) / r.height;
    card.style.setProperty("--rx", ((px - 0.5) * 6).toFixed(2) + "deg");
    card.style.setProperty("--ry", ((0.5 - py) * 6).toFixed(2) + "deg");
    card.style.setProperty("--ty", "-3px");
    card.style.setProperty("--mx", (px * 100).toFixed(1) + "%");
    card.style.setProperty("--my", (py * 100).toFixed(1) + "%");
  });
  document.addEventListener("pointerleave", () => { if (active) { reset(active); active = null; } });
})();

boot();
