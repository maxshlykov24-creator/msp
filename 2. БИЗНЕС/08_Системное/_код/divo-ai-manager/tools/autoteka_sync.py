#!/usr/bin/env python3
"""Отчёты автотеки -> кэш фактов по VIN.

Зачем: бот кидал клиенту ссылку на отчёт и при этом отвечал «лицензии такси
нет», хотя разрешение в отчёте есть. Ссылку видит клиент, содержимое - нет.
Теперь содержимое читает и бот.

Источник: тот же JSON, который тянет страница отчёта:
    https://api.autoteka.ru/v2/report/uuid/<uuid>.json?csAppCode=webDesktop
Ссылки на отчёты лежат в листах «Данные» и «Склад», колонка «Автотека».

Отсюда достаём только проверяемые факты: такси, каршеринг, лизинг, залог,
ограничения, розыск, ДТП, владельцы, регион первичной регистрации. Никаких
интерпретаций: чего в отчёте нет, того нет и в кэше.

Кэш: workspace/state/autoteka.json, VIN -> факты плюс отметка времени.
Запуск: tools/autoteka_sync.py [--quiet] [--force] [--vin VIN]
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from bot.config import settings  # noqa: E402
from tools.stock_sync import (  # noqa: E402
    HEADER,
    read_cars,
    read_warehouse,
    sheets_api,
    speak_owners,
)

MSK = timezone(timedelta(hours=3))
API = "https://api.autoteka.ru/v2/report/uuid/%s.json?csAppCode=webDesktop"
UUID_RE = re.compile(r"uuid/([0-9a-f-]{36})", re.I)
HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/128.0 Safari/537.36"
    ),
    "Accept": "application/json",
    "Referer": "https://autoteka.ru/",
}
TTL_DAYS = 7
CACHE = "autoteka.json"
# За отчётами стоит антифрод Avito: 30-40 запросов подряд ловят
# «Доступ с вашего IP-адреса временно ограничен». Поэтому ходим редко, порциями
# и с паузой - кэш живёт неделю, разогреться за несколько проходов не проблема.
PAUSE_SEC = 6.0
RETRY_SEC = 120.0
MAX_PER_RUN = 12

# На DIVO и фоновый, и ручной запуск используют установленный туннель Автотеки.
_tunnel_installed = Path("/etc/systemd/system/divo-autoteka-proxy.service").is_file()
_report_proxy = settings.llm_proxy
if _tunnel_installed or _report_proxy == "socks5://127.0.0.1:1080":
    _report_proxy = "socks5://127.0.0.1:1081"
REPORT_PROXY = os.environ.get("AUTOTEKA_PROXY", _report_proxy)

# «Не найдено» и «не проверено» в кэш не кладём: модель немедленно превращает
# это в «по базам чисто», а отсутствие записи в реестре ничего не доказывает.
EMPTY_MARKS = ("не найден", "не обнаруж", "не проверен", "нет сведени")

# Пункты проверки происшествий: как называть их клиенту.
NAMES = {
    "accident": "ДТП",
    "insurancePayment": "страховых выплат",
    "service": "кузовного ремонта",
}

# id карточки в отчёте -> как это назвать в карточке машины
RISK_CARDS = {
    "pledge": "залог",
    "registrationRestrictions": "ограничения на регистрацию",
    "stealing": "розыск",
    "arbitrationCases": "арбитражные дела",
    "fines": "неоплаченные штрафы",
    "leasingContracts": "лизинг",
}


def cache_path() -> Path:
    return settings.state_dir / CACHE


def load_cache() -> dict[str, Any]:
    path = cache_path()
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        print("autoteka_sync: кэш не прочитан, начинаем заново: %s" % exc, file=sys.stderr)
        return {}
    return data if isinstance(data, dict) else {}


def save_cache(data: dict[str, Any]) -> None:
    path = cache_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")


def fetch_curl(uuid: str) -> dict[str, Any] | None:
    """Тот же запрос через curl.

    Антифрод Avito смотрит не только на IP: httpx получает 403 «доступ с вашего
    IP-адреса временно ограничен» там, где curl с того же адреса и теми же
    заголовками отдаёт 200. Разница в TLS и HTTP/2, подделывать её из httpx
    дороже, чем позвать curl.
    """
    cmd = ["curl", "-sS", "--max-time", "30", "-A", HEADERS["User-Agent"]]
    for name in ("Accept", "Referer"):
        cmd += ["-H", "%s: %s" % (name, HEADERS[name])]
    if REPORT_PROXY:
        proxy = REPORT_PROXY
        if proxy.startswith("socks5://"):
            cmd += ["--socks5-hostname", proxy[len("socks5://"):]]
        else:
            cmd += ["--proxy", proxy]
    cmd.append(API % uuid)
    try:
        done = subprocess.run(cmd, capture_output=True, timeout=45)
    except (OSError, subprocess.SubprocessError) as exc:
        print("autoteka_sync: curl не сработал: %s" % exc, file=sys.stderr)
        return None
    if done.returncode != 0:
        print("autoteka_sync: curl вернул %s" % done.returncode, file=sys.stderr)
        return None
    try:
        data = json.loads(done.stdout.decode("utf-8", "replace"))
    except ValueError:
        return None
    if not isinstance(data, dict) or not data.get("blocks"):
        return None
    return data


def fetch(uuid: str) -> dict[str, Any] | None:
    """Получить JSON отчёта через настроенный для Автотеки маршрут."""
    import httpx

    data = fetch_curl(uuid)
    if data:
        return data

    kwargs: dict[str, Any] = {"timeout": 30.0, "headers": HEADERS}
    if REPORT_PROXY:
        kwargs["proxy"] = REPORT_PROXY
    resp = None
    for attempt in (1, 2):
        try:
            with httpx.Client(**kwargs) as client:
                resp = client.get(API % uuid)
        except httpx.HTTPError as exc:
            print("autoteka_sync: %s не получен: %s" % (uuid, exc), file=sys.stderr)
            return None
        if resp.status_code != 429 and resp.status_code != 403:
            break
        if attempt == 1:
            time.sleep(RETRY_SEC)  # частые запросы ловят 403, помогает выждать
    if resp is None or resp.status_code != 200:
        print(
            "autoteka_sync: %s -> HTTP %s" % (uuid, resp.status_code if resp else "?"),
            file=sys.stderr,
        )
        return None
    try:
        data = resp.json()
    except ValueError:
        print("autoteka_sync: %s -> не JSON" % uuid, file=sys.stderr)
        return None
    return data if isinstance(data, dict) else None


def cards_of(report: dict[str, Any]) -> dict[str, dict[str, Any]]:
    out: dict[str, dict[str, Any]] = {}
    for block in report.get("blocks") or []:
        if not isinstance(block, dict):
            continue
        for card in block.get("cards") or []:
            if isinstance(card, dict) and card.get("id"):
                out.setdefault(str(card["id"]), card)
    return out


def block_of(report: dict[str, Any], name: str) -> dict[str, Any]:
    for block in report.get("blocks") or []:
        if isinstance(block, dict) and block.get("name") == name:
            return block
    return {}


def _items(card: dict[str, Any]) -> list[dict[str, Any]]:
    """Плоский список пар ключ-значение из вложенных lists карточки."""
    out: list[dict[str, Any]] = []
    add = (card.get("additional") or {}) if isinstance(card.get("additional"), dict) else {}
    for lst in add.get("lists") or []:
        if not isinstance(lst, dict):
            continue
        for item in lst.get("items") or []:
            if not isinstance(item, dict):
                continue
            if item.get("title"):
                out.append({"key": "заголовок", "value": item["title"]})
            for pair in item.get("items") or []:
                if isinstance(pair, dict) and pair.get("key"):
                    out.append({"key": pair["key"], "value": pair.get("value")})
    return out


def taxi_of(cards: dict[str, Any]) -> str:
    """Только найденное. «Не найдено» в кэш не кладём.

    Отсутствие записи в реестре не значит, что машина не таксовала, а модель
    из «не найдено» немедленно делает «по базам чисто» - это ложь клиенту.
    """
    card = cards.get("taxiData")
    if not card or card.get("status") == "ok":
        return ""
    bits: list[str] = []
    for pair in _items(card):
        if pair["key"] in ("заголовок", "Регион выдачи", "Статус разрешения") and pair["value"]:
            bits.append(str(pair["value"]))
    tail = ", ".join(bits[:3])
    return "есть разрешение на работу в такси%s" % (" (%s)" % tail if tail else "")


def carsharing_of(cards: dict[str, Any]) -> str:
    """Каршеринг в отчёт почти никогда не попадает, поэтому «не найдено» молчит."""
    card = cards.get("carsharingData")
    if not card or card.get("status") == "ok":
        return ""
    return "по отчёту есть сведения об использовании в каршеринге"


def is_empty_phrase(text: str) -> bool:
    low = (text or "").lower()
    return any(mark in low for mark in EMPTY_MARKS)


def risks_of(cards: dict[str, Any]) -> list[str]:
    out: list[str] = []
    for card_id, label in RISK_CARDS.items():
        card = cards.get(card_id)
        if not card or card.get("status") == "ok":
            continue
        title = str(card.get("title") or "").strip()
        if is_empty_phrase(title):
            continue  # «ограничения не проверены» это не риск и не гарантия
        out.append(title or label)
    return out


def incidents_of(card: dict[str, Any]) -> list[str]:
    """Сводка происшествий: сколько ДТП, когда последнее, был ли ремонт.

    Автотека кладёт события во вложенные группы, и там же лежат район, число
    участников и суммы расчётов вплоть до рубля. В карточку это не идёт: клиенту
    нужен факт, а простыня из шести ДТП с адресами звучит как приговор машине и
    ровно поэтому уводит разговор от осмотра. Детали он увидит по ссылке, а
    разберёт их на звонке.
    """
    dates: list[str] = []
    repairs = payments = False
    groups = ((card.get("additional") or {}).get("incidentEventsGroups")) or []
    for group in groups:
        for event in (group or {}).get("events") or []:
            if not isinstance(event, dict):
                continue
            label = str(event.get("label") or "").strip()
            if not label or is_empty_phrase(label):
                continue
            low = label.lower()
            date = str(event.get("date") or "").strip(" -\u00a0")
            if low.startswith("дтп"):
                if date:
                    dates.append(date)
            elif "ремонт" in low:
                repairs = True
            elif "выплата" in low:
                payments = True
    out: list[str] = []
    if dates:
        if len(dates) == 1:
            out.append("одно ДТП, %s" % dates[0])
        else:
            out.append("%d ДТП, последнее %s" % (len(dates), dates[-1]))
    if repairs:
        out.append("есть записи о ремонте")
    if payments:
        out.append("есть страховые выплаты")
    return out


def empty_events_of(card: dict[str, Any]) -> list[str]:
    """Пункты проверки, по которым в группе происшествий ничего не нашлось."""
    out: list[str] = []
    groups = ((card.get("additional") or {}).get("incidentEventsGroups")) or []
    for group in groups:
        for event in (group or {}).get("events") or []:
            if not isinstance(event, dict):
                continue
            label = str(event.get("label") or "").strip()
            if label and is_empty_phrase(label):
                out.append(label)
    return out


def damage_of(report: dict[str, Any]) -> str:
    """Сведения отчёта о ДТП и ремонте; отсутствие записи не доказывает отсутствие события."""
    card = None
    for block in report.get("blocks") or []:
        if not isinstance(block, dict):
            continue
        if block.get("type") != "incidentEventsGroup":
            continue
        for item in block.get("cards") or []:
            if isinstance(item, dict) and item.get("id") == "incidentEventsGroups":
                card = item
                break
    if not card:
        return ""
    pairs = [
        (str(pair.get("key") or ""), str(pair.get("value") or "").strip())
        for pair in card.get("list") or []
        if isinstance(pair, dict) and str(pair.get("value") or "").strip()
    ]
    hits = incidents_of(card) or [
        value for _, value in pairs if not is_empty_phrase(value)
    ]
    if hits:
        # Рядом с найденным ДТП сразу говорим, чего не нашли: для клиента
        # «ремонта и выплат нет» весит не меньше самого факта столкновения.
        joined = " ".join(hits)
        if "ремонт" not in joined and "выплат" not in joined and empty_events_of(card):
            hits.append("записи о ремонте и страховых выплатах в отчёте не найдены")
        return ", ".join(hits)
    if card.get("status") != "ok":
        # Заголовок «1 происшествие» без расшифровки: деталей в отчёте нет, но
        # сам факт клиент по ссылке увидит, и промолчать про него нельзя.
        return str(card.get("title") or "").strip()
    if not pairs:
        return ""
    checked = [NAMES[key] for key, _ in pairs if key in NAMES]
    if not checked:
        return ""
    # Не «ДТП, выплат и ремонта нет»: запятая после «ДТП» читается как «есть».
    return "По отчёту записи о ДТП и кузовном ремонте не найдены; это не подтверждает отсутствие окрасов или ремонта"


def owners_of(report: dict[str, Any]) -> str:
    block = block_of(report, "ownersHistory")
    if not block:
        return ""
    title = str(block.get("title") or "").strip()
    alerts = [
        str(a.get("text") or "").strip()
        for a in (block.get("alerts") or [])
        if isinstance(a, dict)
    ]
    blob = "; ".join(x for x in [title] + alerts if x)
    return speak_owners(blob)


def region_of(report: dict[str, Any]) -> str:
    """Регион первичной регистрации: клиенты спрашивают «где эксплуатировалась»."""
    block = block_of(report, "exploitationHistory")
    for card in block.get("cards") or []:
        add = (card.get("additional") or {}) if isinstance(card, dict) else {}
        for group in add.get("exploitationHistory") or []:
            for event in (group or {}).get("events") or []:
                label = str((event or {}).get("label") or "")
                loc = str((event or {}).get("location") or "").strip()
                if loc and "регистрац" in label.lower():
                    return loc
    return ""


def facts_of(report: dict[str, Any]) -> dict[str, Any]:
    cards = cards_of(report)
    head = report.get("head") or {}
    facts = {
        "такси": taxi_of(cards),
        "каршеринг": carsharing_of(cards),
        "риски": risks_of(cards),
        "повреждения": damage_of(report),
        "владельцы": owners_of(report),
        "регион регистрации": region_of(report),
        "vin отчёта": str(head.get("vin") or "").strip().upper(),
    }
    return {k: v for k, v in facts.items() if v}


def links_from_sheets() -> dict[str, str]:
    """VIN -> ссылка на отчёт из листов «Данные» и «Склад»."""
    svc = sheets_api()
    rows = read_cars(svc, settings.data_sheet) + read_warehouse(svc)
    out: dict[str, str] = {}
    for row in rows:
        d = dict(zip(HEADER, row))
        vin = (d["VIN"] or "").strip().upper()
        url = (d.get("Автотека") or "").strip()
        if vin and url.startswith("http"):
            out.setdefault(vin, url)
    return out


def fresh(entry: Any) -> bool:
    if not isinstance(entry, dict):
        return False
    stamp = entry.get("обновлено")
    if not stamp:
        return False
    try:
        when = datetime.fromisoformat(stamp)
    except ValueError:
        return False
    return datetime.now(MSK) - when < timedelta(days=TTL_DAYS)


def main() -> int:
    quiet = "--quiet" in sys.argv
    force = "--force" in sys.argv
    only = ""
    if "--vin" in sys.argv:
        idx = sys.argv.index("--vin")
        only = sys.argv[idx + 1].strip().upper() if idx + 1 < len(sys.argv) else ""

    try:
        links = links_from_sheets()
    except Exception as exc:  # noqa: BLE001 — автотека не должна ронять бота
        print("autoteka_sync: листы не прочитаны: %s" % exc, file=sys.stderr)
        return 1

    cache = load_cache()
    got = skipped = failed = 0
    for vin, url in sorted(links.items()):
        if only and vin != only:
            continue
        if not force and fresh(cache.get(vin)):
            skipped += 1
            continue
        if got >= MAX_PER_RUN and not only:
            break  # остальное доберём следующим проходом, антифрод не любит серии
        m = UUID_RE.search(url)
        if not m:
            failed += 1
            continue
        if got:
            time.sleep(PAUSE_SEC)
        report = fetch(m.group(1))
        if not report:
            failed += 1
            if failed >= 3 and not got:
                print("autoteka_sync: три отказа подряд, останавливаюсь", file=sys.stderr)
                break
            continue
        facts = facts_of(report)
        if not facts:
            failed += 1
            continue
        cache[vin] = {
            "обновлено": datetime.now(MSK).isoformat(timespec="seconds"),
            "факты": facts,
        }
        got += 1

    # машины уехали со склада - их отчёты в кэше только мешают
    for vin in list(cache):
        if vin not in links:
            cache.pop(vin, None)

    save_cache(cache)
    if not quiet:
        print(
            "autoteka_sync: %d обновлено, %d свежих, %d без отчёта, всего в кэше %d"
            % (got, skipped, failed, len(cache))
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
