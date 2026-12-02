"""HTTPS client for one amoCRM account, with a separate native merge adapter."""
import html
import json
import os
import re
import time
from urllib import error, parse, request


class ApiError(RuntimeError):
    def __init__(self, path, status):
        super().__init__(f"{path.split('?')[0]}: HTTP {status}")
        self.status = status


class NoRedirect(request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


class AmoCRM:
    def __init__(self, account_id):
        raw = os.environ["AMOCRM_SUBDOMAIN"].strip().removeprefix("https://").rstrip("/")
        host = raw if "." in raw else raw + ".amocrm.ru"
        if not re.fullmatch(r"[a-z0-9-]+\.amocrm\.ru", host):
            raise ValueError("Нужен поддомен amoCRM.ru")
        self.base = "https://" + host
        self.token = os.environ["AMOCRM_LONG_LIVED_TOKEN"].strip()
        self.http = request.build_opener(NoRedirect())
        self.last = 0.0
        if not self.token or self.call("/api/v4/account").get("id") != account_id:
            raise RuntimeError("ID аккаунта не совпадает с настройками")

    def call(self, path, *, query=None, form=None, payload=None):
        headers = {"Authorization": "Bearer " + self.token, "Accept": "application/json",
                   "User-Agent": "MSProduct-Merge/1"}
        body = None
        if form is not None:
            body = parse.urlencode(form).encode()
            headers.update({"Content-Type": "application/x-www-form-urlencoded",
                            "X-Requested-With": "XMLHttpRequest"})
        elif payload is not None:
            headers["Content-Type"] = "application/json"
            body = json.dumps(payload).encode()
        url = self.base + path
        if query:
            url += "?" + parse.urlencode(query, doseq=True)
        time.sleep(max(0, self.last + 0.22 - time.monotonic()))
        self.last = time.monotonic()
        try:
            with self.http.open(request.Request(url, data=body, headers=headers), timeout=20) as r:
                if r.status == 204:
                    return {}
                if "json" not in r.headers.get_content_type():
                    raise RuntimeError(f"CRM вернула неожиданный тип ответа для {path}")
                return json.load(r)
        except error.HTTPError as exc:
            raise ApiError(path, exc.code) from None

    def cards(self, entity, prefix):
        query = {"limit": 250, "with": "leads" if entity == "contacts" else "contacts",
                 "order[id]": "asc"}
        if prefix:
            query["query"] = prefix
        page = 1
        while True:
            result = self.call("/api/v4/" + entity, query=dict(query, page=page))
            if not result:
                return
            rows = result["_embedded"][entity]
            yield from rows
            if not result.get("_links", {}).get("next"):
                return
            if not rows:
                raise RuntimeError("CRM вернула пустую промежуточную страницу")
            page += 1

    def card(self, entity, card_id):
        try:
            result = self.call(f"/api/v4/{entity}/{card_id}",
                               query={"with": "leads" if entity == "contacts" else "contacts"})
        except ApiError as exc:
            if exc.status == 404:
                return None
            raise
        if not result or result.get("is_deleted"):
            return None
        if result.get("id") != card_id:
            raise RuntimeError("CRM вернула другую карточку")
        return result

    def compare(self, entity, keep, drop):
        result = self.call(f"/ajax/merge/{entity}/info/", form=[("id[]", keep), ("id[]", drop)])
        data = result.get("response")
        if result.get("status") != "success" or not isinstance(data, dict):
            raise RuntimeError("CRM не подтвердила доступ к сравнению")
        if sorted(map(int, data["elements"])) != sorted([keep, drop]):
            raise RuntimeError("CRM сравнивает другую пару")
        return data

    def save(self, entity, fields):
        return self.call(f"/ajax/merge/{entity}/save", form=fields)

    def merge_events(self, entity, keep, drop, since):
        result = self.call("/api/v4/events", query={
            "filter[type][]": "entity_merged", "filter[entity][]": entity[:-1],
            "filter[entity_id][]": [keep, drop], "filter[created_at][from]": since, "limit": 100
        })
        return {r["id"] for r in result.get("_embedded", {}).get("events", [])
                if r.get("type") == "entity_merged" and r["entity_id"] in (keep, drop)}


def wire_value(raw):
    if isinstance(raw, str):
        return html.unescape(raw)
    if type(raw) in (float, int):
        return str(raw)
    raise ValueError("Неизвестный формат значения поля при объединении")


def merge_form(data, keep, drop):
    """Use the field names/options returned by the account's comparison form."""
    pairs = [("id[]", keep), ("id[]", drop), ("result_element[ID]", keep)]
    for key, entries in data["compare_values"].items():
        name = data["controls"].get(key, {}).get("name", "")
        if not re.fullmatch(r"result_element(?:\[[A-Za-z0-9_]*\])+", name):
            raise ValueError(f"Неподдерживаемое поле сравнения: {key}")
        all_values = []
        for record_id in (keep, drop):
            options = entries.get(str(record_id), {}).get("values", [])
            for item in options:
                raw = item["value"]
                if raw is None or raw == "":
                    continue
                if isinstance(raw, dict) and key in {"LEADS", "CONTACTS", "COMPANY", "COMPANIES"}:
                    values = list(raw)
                    if any(not str(i).isdigit() for i in values):
                        raise ValueError(f"Неизвестный формат связи: {key}")
                else:
                    values = [raw]
                all_values.extend(wire_value(value) for value in values)
        values = list(dict.fromkeys(all_values))
        if not name.endswith("[]"):
            values = values[:1]
        pairs.extend((name, value) for value in values)
    if not any(k == "result_element[NAME]" for k, _ in pairs):
        raise ValueError("CRM не вернула имя основной карточки")
    return pairs
