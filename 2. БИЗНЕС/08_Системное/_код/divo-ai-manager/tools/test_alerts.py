"""Проверка формулировок алертов, номера и рабочего окна."""
from __future__ import annotations

from datetime import datetime
from zoneinfo import ZoneInfo
import time

from bot.alerts import brief_from_history, compact_thread, format_alert, format_taken, next_ping, pretty_phone, take_keyboard
from bot.nudge import (
    extract_phone,
    extract_phone_from_history,
    is_caller_id_paste,
    is_complaint,
    is_existing_buyer,
    asked_leasing,
    asked_credit,
    asked_torg,
    asks_if_car_wrong,
    asked_heater,
    asked_media,
    asked_condition,
    asked_visit,
    asks_about_call,
    needs_reply,
    urgent_reason,
    wants_call,
    wants_person,
)

MSK = ZoneInfo("Europe/Moscow")


def at(hour: int, minute: int = 0) -> datetime:
    return datetime(2026, 9, 14, hour, minute, tzinfo=MSK)


def test_needs_reply():
    assert needs_reply("👍") is False
    assert needs_reply("👍🤝") is False
    assert needs_reply("ок") is False
    assert needs_reply("Хорошо") is False
    assert needs_reply("спасибо") is False
    assert needs_reply("ок спасибо") is False
    assert needs_reply("ок, а цена какая?") is True
    assert needs_reply("есть без ДТП?") is True
    assert needs_reply("8 900 111-22-33") is True
    assert needs_reply("Клиент прислал фото") is True
    assert needs_reply("Клиент прислал голосовое") is False
    assert needs_reply("Клиент прислал видео") is False
    assert needs_reply("не актуально") is False
    assert needs_reply("Неактуально, спасибо") is False
    assert needs_reply("данное предложение не интересует Спасибо") is False
    assert needs_reply("Удачи парни") is False
    assert needs_reply("подумаю") is True
    assert needs_reply("да актуально") is True
    assert needs_reply("да") is True
    assert needs_reply("нет") is True
    assert needs_reply("Сообщение удалено") is False
    assert needs_reply("Это вы мне звонили") is True


def test_phone():
    from bot.nudge import (
        asked_noncar_trade,
        drop_messenger_choice,
        drop_phone_ask,
        history_has_phone,
        keep_noncar_boundary,
        named_messenger,
        refresh,
        should_stop_nudge,
        still_noncar_trade,
    )

    assert extract_phone("мой 8 900 111-22-33") == "79001112233"
    assert extract_phone("+79502292544") == "79502292544"
    assert extract_phone("пишите на 8 495 089 29 29") == ""
    assert extract_phone("+79192863777 Максим (телеграмм)") == "79192863777"
    assert extract_phone("89101822297") == "79101822297"
    assert extract_phone("9101822297") == "79101822297"
    assert extract_phone("910 182-22-97") == "79101822297"
    vin_phone = "SCA665C07EUX77820\n89107470044"
    assert extract_phone(vin_phone) == "79107470044"
    listing = (
        "Здравствуйте, обмен интересует?\n"
        "https://auto.ru/cars/used/sale/mercedes/cls_klasse/1126101656-d22b0019/"
    )
    assert extract_phone(listing) == ""
    assert not history_has_phone([{"role": "user", "content": listing}])
    assert extract_phone(listing + "\n89101822297") == "79101822297"
    assert extract_phone("https://www.avito.ru/moskva/avtomobili/bmw_1126101656") == ""
    assert extract_phone("1126101656-d22b0019") == ""
    assert extract_phone("https://wa.me/79101822297") == "79101822297"
    assert extract_phone("SCA665C07EUX77820 89107470044") == "79107470044"
    assert extract_phone_from_history(
        [{"role": "user", "content": vin_phone}]
    ) == "79107470044"

    paint = "Подскажите, пожалуйста, как смотрите на то, чтобы осуществить обмен на картину?"
    assert asked_noncar_trade(paint)
    assert not asked_noncar_trade("на обмен мою машину заберете?")
    cnc = (
        "Здравствуйте, нету желание открыть бизнес постоянно приносящий доход, "
        "на вашу машину обмен, если интересно откройте пожалуйста мою стороницу "
        "Авито, станок промышленного масштаба ЧПУ, если вам не интересует станок, "
        "а найдёте клиента на станок, я покупаю вашу машину"
    )
    assert asked_noncar_trade(cnc)
    assert asked_noncar_trade("найдите клиента на станок, я покупаю вашу машину")
    assert not asked_noncar_trade("станок не предлагаю, интересует машина")
    hist_cnc = [
        {"role": "user", "content": cnc},
        {
            "role": "assistant",
            "content": "Мы работаем только с денежным расчётом или обменом на автомобиль",
        },
    ]
    assert still_noncar_trade(hist_cnc)
    assert should_stop_nudge(hist_cnc)
    kept = keep_noncar_boundary(
        [
            "Доброй ночи! Мы работаем только с денежным расчётом или обменом на автомобиль, обмен на станок и посредничество по его продаже не рассматриваем",
            "Если интересна машина за наличные или расчётный счёт, напишите номер, обсудим",
            "Напишите, пожалуйста, ваш номер телефона для связи",
        ]
    )
    assert len(kept) == 1
    assert "номер" not in kept[0].lower()
    assert "если интерес" not in kept[0].lower()
    assert "автомобил" in kept[0].lower()
    hist_paint = [
        {"role": "user", "content": paint},
        {"role": "assistant", "content": "Обмен на картину не рассматриваем"},
    ]
    assert still_noncar_trade(hist_paint)
    assert should_stop_nudge(hist_paint)
    hist_paint.append(
        {
            "role": "user",
            "content": "Машина интересует, но нет смысла что то обсуждать, если Вы обмен не рассматриваете",
        }
    )
    assert still_noncar_trade(hist_paint)
    cut_phone = drop_phone_ask(
        "Обмен на картину не рассматриваем, только деньги: наличные или расчётный счёт. "
        "Если интересна машина, напишите номер, обсудим подробнее"
    )
    assert "номер" not in cut_phone.lower()
    assert "налич" in cut_phone.lower()
    from bot.crm import amo_client as amo

    assert amo.amo_phone("89101822297") == "+79101822297"
    assert amo.amo_phone("9101822297") == "+79101822297"
    assert amo.amo_phone("+7 910 182-22-97") == "+79101822297"
    assert amo.amo_phone("79101822297") == "+79101822297"
    assert amo.amo_phone("994993845959") == "+994993845959"
    assert amo.contact_has_phone(
        {
            "custom_fields_values": [
                {"field_code": "PHONE", "values": [{"value": "+7 910 182-22-97"}]}
            ]
        },
        "89101822297",
    )
    az = "+994993845959 если удобно напишите пожалуйста ватцап или тг данный момент нахожусь за границей"
    assert extract_phone(az) == "994993845959"
    assert extract_phone("994993845959") == "994993845959"
    assert history_has_phone([{"role": "user", "content": az}])
    assert named_messenger(az)
    assert pretty_phone("994993845959") == "+994993845959"
    hist = [
        {"role": "user", "content": az},
        {"role": "assistant", "content": "Хорошо, принял. Напишите, туда напишу. Ватсап или Телеграм"},
        {"role": "user", "content": "Хорошо спасибо"},
    ]
    assert should_stop_nudge(hist)
    assert refresh({"count": 0, "waiting": True}, hist)["waiting"] is False
    # Уже ушли два утренних догона: последнее слово за нами, номер всё равно есть.
    after = hist + [
        {"role": "assistant", "content": "Напишите, пожалуйста, ваш номер телефона для связи"},
        {
            "role": "assistant",
            "content": "Машина в наличии. Приезжайте посмотреть вживую. Мы на Автозаводской 18",
        },
    ]
    assert should_stop_nudge(after)
    assert refresh({"count": 2, "waiting": True}, after)["waiting"] is False
    cut = drop_messenger_choice("Хорошо, принял. Напишите, туда напишу. Ватсап или Телеграм")
    assert "или" not in cut.lower()
    assert "принял" in cut.lower()
    assert drop_phone_ask("Напишите, пожалуйста, ваш номер телефона для связи") == ""

    hist = [
        {"role": "user", "content": "+79502292544"},
        {"role": "assistant", "content": "Принял, в ближайшее время наберу"},
        {"role": "user", "content": "Это и есть мой номер +79502292544"},
        {"role": "user", "content": "Вы звонили"},
        {"role": "assistant", "content": "Да, это мы. Наберу ещё раз в ближайшее время"},
        {"role": "user", "content": "+79275282888"},
        {"role": "user", "content": "Это вы мне звонили"},
    ]
    assert extract_phone_from_history(hist) == "79502292544"
    assert is_caller_id_paste("+79275282888", hist[:-2])
    assert not is_caller_id_paste("+79502292544", [])
    swapped = [
        {"role": "user", "content": "+79502292544"},
        {"role": "user", "content": "другой номер +79001112233"},
    ]
    assert extract_phone_from_history(swapped) == "79001112233"
    assert extract_phone_from_history([{"role": "user", "content": "8 900 111-22-33"}]) == "79001112233"


def test_urgent_reason():
    assert urgent_reason("+79502292544", []) == "phone"
    from bot.crm import PAUSE_REASONS, URGENT_REASONS

    assert "phone" in URGENT_REASONS
    assert "phone" not in PAUSE_REASONS
    assert {"call", "complaint", "handoff", "aftersale"} <= PAUSE_REASONS
    assert "aftersale" in URGENT_REASONS
    assert is_existing_buyer(
        "Здравствуйте! 3 сентября покупал автомобиль с номером 100. Залог пока не снят."
    )
    assert is_existing_buyer("Гасил залог в ВТБ, а тут уже 2 недели")
    assert not is_existing_buyer("Хочу купить X-Trail, цена какая?")
    assert urgent_reason(
        "3 сентября покупал автомобиль с номером 100. Залог пока не снят.",
        [],
    ) == "aftersale"
    assert urgent_reason("это развод", []) == "complaint"
    assert urgent_reason("дайте живого человека", []) == "handoff"
    hist = [{"role": "user", "content": "мой 8 900 111-22-33"}]
    assert urgent_reason("это развод", hist) == "complaint"
    assert urgent_reason("дайте живого человека", hist) == "handoff"
    assert urgent_reason("перезвоните", hist) == "call"
    assert urgent_reason("Это вы мне звонили", hist) == "call"
    assert urgent_reason("Вы звонили", hist) == "call"
    assert urgent_reason("Это вы мне звонили", []) == ""
    assert urgent_reason("ок", hist) == ""
    assert urgent_reason("89001112233", hist) == "phone"  # Повторы передачи отсекает CRM.
    call_hist = hist + [{"role": "user", "content": "Вы звонили"}]
    assert urgent_reason("+79275282888", call_hist) == "call"
    assert (
        extract_phone_from_history(call_hist + [{"role": "user", "content": "+79275282888"}])
        == "79001112233"
    )


def test_brief_skips_listing_spec():
    brief = brief_from_history(
        [
            {
                "role": "user",
                "content": "Здравствуйте, я с другого города. Можно приехать на осмотр?",
            },
            {
                "role": "assistant",
                "content": "Так, FAW Bestune NAT 2023 года, пробег 6798 км, белый, 1. 7 млн. Это наш экземпляр, всё верно",
            },
            {"role": "user", "content": "Вы звонили"},
        ],
        "call",
    )
    low = brief.lower()
    assert "так," not in low
    assert not low.startswith("так")
    assert "пробег" not in low
    assert "6798" not in brief
    assert "белый" not in low
    assert "1. 7" not in brief and "1.7" not in brief
    assert "наш экземпляр" not in low
    assert "наберу" not in low
    assert "года,, 1" not in brief
    assert "осмотр" in low
    assert "звон" in low
    assert "другого города" in low
    assert low.count("звон") == 1


def test_unsolicited():
    from bot.human import drop_unsolicited

    price = [
        {"role": "user", "content": "Цена реальная?"},
    ]
    assert not asked_torg(price)
    assert not asked_leasing(price)
    cut = drop_unsolicited(
        "Да, цена в объявлении реальная. Комплиментарный торг можем обсудить при осмотре",
        allow_torg=False,
        allow_leasing=False,
    )
    assert "торг" not in cut.lower()
    assert "реальная" in cut.lower() or "объявлен" in cut.lower()
    lease = drop_unsolicited(
        "Машина в наличии. В лизинг тоже можно оформить",
        allow_leasing=False,
    )
    assert "лизинг" not in lease.lower()
    assert "наличии" in lease.lower()
    keep = drop_unsolicited(
        "Лизинг только с полным НДС",
        allow_leasing=True,
    )
    assert "лизинг" in keep.lower()
    torg_ask = [{"role": "user", "content": "скидку сделаете?"}]
    assert asked_torg(torg_ask)
    assert asked_torg(
        [{"role": "user", "content": "Добрый день, за 3,5 млн продадите многодетной семье?"}]
    )
    assert asked_torg(
        [{"role": "user", "content": "Добрый вечер ! 6,5 готов приехать х."}]
    )
    assert asked_torg([{"role": "user", "content": "ЗА 16 млн возьму"}])
    assert asked_torg([{"role": "user", "content": "возьму за 16"}])
    assert not asked_torg([{"role": "user", "content": "за 16 млн какой пробег?"}])
    assert asked_torg(
        [{"role": "user", "content": "Если быстро приеду, какой минимум готовы обсуждать?"}]
    )
    from bot.nudge import asks_minimum, defers_contact, holds_phone, wants_write_here as write_here

    assert asks_minimum("Какой минимум готовы обсуждать при оплате наличными?")

    stay = "Пока удобнее продолжить здесь. Если по цене договоримся, тогда обменяемся контактами."
    assert write_here(stay)
    assert defers_contact(stay)
    assert holds_phone(stay, [{"role": "user", "content": stay}])
    assert asked_torg([{"role": "user", "content": "Добрый день, за 1,5 интересно?"}])
    assert asked_torg(
        [{"role": "user", "content": "Если надумаете, за 1,5 интересно"}]
    )
    assert asks_if_car_wrong("С ней что то не так ?")
    assert not asks_if_car_wrong("за 1,5 интересно")
    assert asked_leasing([{"role": "user", "content": "а в лизинг можно?"}])
    from bot.human import soften_lease_status
    from bot.nudge import cited_lease_report

    simple = "Посмотрел. Машина в лизинге была?"
    assert not cited_lease_report(simple)
    assert cited_lease_report("в автотеке до 28 года в лизинге")
    dump = (
        "По отчёту может отображаться лизинг, но по факту машина выкуплена, "
        "документы у нас, на сделке покажем"
    )
    short = soften_lease_status(dump, cited_report=False)
    assert short == "Нет, выкуплена"
    assert "отч" not in short.lower()
    keep_report = soften_lease_status(dump, cited_report=True)
    assert "отч" in keep_report.lower()
    assert not asked_heater([{"role": "user", "content": "За наличку торг есть?"}])
    assert asked_heater([{"role": "user", "content": "а вебасто стоит?"}])
    cut_heat = drop_unsolicited(
        "В разумных пределах торг и условия можем обсудить после осмотра. "
        "Машина живая, дизельный отопитель на ней есть. Можно посмотреть в шоуруме",
        allow_torg=True,
        allow_heater=False,
    )
    assert "отопител" not in cut_heat.lower()
    assert "торг" in cut_heat.lower()
    keep_heat = drop_unsolicited(
        "Да, дизельный отопитель стоит",
        allow_heater=True,
    )
    assert "отопител" in keep_heat.lower()
    photo = [
        {
            "role": "user",
            "content": "Я сам из Крыма настроен на покупку если скинете фото и жене понравится на выходных могу приехать к вам",
        }
    ]
    assert asked_media(photo)
    assert not asked_condition(photo)
    dump = drop_unsolicited(
        "Понял, тогда фото по этому Monjaro сейчас отправим. "
        "По состоянию: пробег 70 тысяч, состояние хорошее, машина не новая, но не била. "
        "Автотеки по этому экземпляру нет, так что данных по ДТП и окрасам из отчёта не покажу, "
        "но по кузову всё видно при осмотре. На выходных ждём, если жене понравится",
        allow_condition=False,
    )
    assert "пробег" not in dump.lower()
    assert "дтп" not in dump.lower()
    assert "автотек" not in dump.lower()
    assert "фото" in dump.lower()
    assert "выходных" in dump.lower()
    keep_cond = drop_unsolicited(
        "ДТП не было, кузов не чинили",
        allow_condition=True,
    )
    assert "дтп" in keep_cond.lower()
    from bot.human import soften_hard_torg

    slammed = soften_hard_torg(
        "Цена по этой машине зафиксирована в объявлении, 4 300 000 рублей. Продать за 3,5 не сможем",
        allow_torg=True,
    )
    assert "не сможем" not in slammed.lower()
    assert "зафиксирован" not in slammed.lower()
    assert "4 300 000" in slammed
    assert "разумных пределах" in slammed.lower()
    assert "осмотр" in slammed.lower()
    keep_hard = soften_hard_torg("Продать за 3,5 не сможем", allow_torg=False)
    assert "не сможем" in keep_hard.lower()
    bora = soften_hard_torg(
        "Цена в объявлении 1 600 000, это финальная сумма, без торга сейчас предложить не могу",
        allow_torg=True,
    )
    assert "без торга" not in bora.lower()
    assert "финальн" not in bora.lower()
    assert "1 600 000" in bora
    assert "разумных пределах" in bora.lower()
    think = soften_hard_torg("Хорошо, подумайте", allow_torg=True)
    assert "подумайте" not in think.lower()
    assert "разумных пределах" in think.lower()
    locked = soften_hard_torg(
        "Цена просто фиксированная, торга по ней нет. Можете подъехать посмотреть в любой день с 10:00 до 20:00",
        allow_torg=True,
    )
    assert "торга" not in locked.lower()
    assert "фиксирован" not in locked.lower()
    assert "посмотреть" in locked.lower()
    assert "разумных пределах" in locked.lower()
    agree = soften_hard_torg(
        "Все верно, в разумных пределах торг и условия можем обсудить после осмотра.",
        allow_torg=True,
    )
    assert not agree.lower().startswith("все верно")
    assert "разумных пределах" in agree.lower()


def test_credit_product_never_reaches_client():
    from bot.human import drop_credit_product, for_chat

    raw = (
        "Кредит рассматриваем, банки-партнеры Альфа-банк, ВТБ, Сбер, ОТП и другие. "
        "Точные условия посчитает кредитный специалист. "
        "Напишите, пожалуйста, контактный телефон, смогу позвонить и подробнее "
        "обсудим вопрос приобретения"
    )
    out = for_chat(raw)
    low = out.lower()
    assert "альфа" not in low
    assert "втб" not in low
    assert "сбер" not in low
    assert "отп" not in low
    assert "рассматрива" not in low
    assert "специалист" not in low
    assert "наличн" in low
    assert "телефон" in low
    assert asked_credit([{"role": "user", "content": "В кредит можно?"}])
    assert not asked_credit([{"role": "user", "content": "есть в наличии?"}])
    yes = drop_credit_product("Да, в кредит можно оформить")
    assert "альфа" not in yes.lower()
    assert "наличн" in yes.lower()
    assert "кредит" not in yes.lower() or "наличн" in yes.lower()


def test_greeting_and_paper():
    from datetime import datetime
    from zoneinfo import ZoneInfo

    from bot.human import bang_greeting, drop_paper_talk, ensure_greeting, for_chat, greeting_now, glue_lonely_greeting, greeting_only

    msk = ZoneInfo("Europe/Moscow")
    day = datetime(2026, 9, 15, 14, 0, tzinfo=msk)
    night = datetime(2026, 9, 15, 2, 41, tzinfo=msk)
    morn = datetime(2026, 9, 15, 8, 0, tzinfo=msk)
    eve = datetime(2026, 9, 15, 19, 0, tzinfo=msk)
    late = datetime(2026, 9, 15, 23, 10, tzinfo=msk)
    assert greeting_now(morn) == "Доброе утро!"
    assert greeting_now(day) == "Добрый день!"
    assert greeting_now(eve) == "Добрый вечер!"
    assert greeting_now(late) == "Доброй ночи!"
    assert greeting_now(night) == "Доброй ночи!"
    assert greeting_now(datetime(2026, 9, 15, 4, 0, tzinfo=msk)) == "Доброе утро!"
    assert greeting_now(datetime(2026, 9, 15, 18, 0, tzinfo=msk)) == "Добрый вечер!"
    assert bang_greeting("Добрый день. Машина в наличии", day) == "Добрый день! Машина в наличии"
    assert bang_greeting("Добрый день! Машина в наличии", day) == "Добрый день! Машина в наличии"
    assert bang_greeting("Доброе утро, смотрите", morn) == "Доброе утро! Смотрите"
    assert bang_greeting("Добрый день!", night) == "Доброй ночи!"
    raw = (
        "Добрый день. Такой машины строки с ценой на юрлицо/НДС в базе пока нет. "
        "Продажу с НДС по ней подтвержу отдельно"
    )
    cut = drop_paper_talk(raw)
    assert "базе" not in cut.lower()
    assert "строк" not in cut.lower()
    assert "/" not in cut
    chat = for_chat(raw)
    assert chat.startswith(greeting_now())
    assert "базе" not in chat.lower()
    assert "строк" not in chat.lower()
    assert "ндс" in chat.lower()
    leak = drop_paper_talk(
        "Отчёт автотеки я сходу не поднимал, чтобы вас не дезинформировать"
    )
    assert "сходу" not in leak.lower()
    assert "дезинформировать" not in leak.lower()
    comma = drop_paper_talk("Добрый день, в карточке нет дизельного нагревателя")
    assert comma.startswith(greeting_now())
    assert ensure_greeting(["Уточню по этой машине"], first=True, moment=day)[0].startswith(
        "Добрый день!"
    )
    assert ensure_greeting(["Добрый день! Машина в наличии"], first=True, moment=night)[
        0
    ].startswith("Доброй ночи!")
    assert ensure_greeting(["Уточню"], first=False) == ["Уточню"]
    assert greeting_only("Доброе утро!")
    assert greeting_only("Добрый день!")
    assert not greeting_only("Доброе утро! Машина в наличии")
    assert glue_lonely_greeting(
        ["Доброе утро!", "Посмотреть можно в любой день с 10:00 до 20:00"]
    ) == ["Доброе утро! Посмотреть можно в любой день с 10:00 до 20:00"]
    assert glue_lonely_greeting(["Машина в наличии"]) == ["Машина в наличии"]
    from bot.human import INVITE_FIRST

    q = "Здравствуйте, когда можно приехать посмотреть автомобиль"
    assert asked_visit(q)
    filled = "Доброе утро! " + INVITE_FIRST
    assert "с 10:00 до 20:00" in filled
    assert "Автозаводской 18" in filled


def test_after_contact_no_push():
    from bot.human import drop_push_after_contact
    from bot import store

    link = "https://autoteka.ru/report/web/uuid/abc"
    raw = "Отчёт вот: %s. Приезжайте посмотреть. В ближайшее время наберу" % link
    cut = drop_push_after_contact(raw)
    assert "autoteka.ru" in cut
    assert "приезжайте" not in cut.lower()
    assert "набер" not in cut.lower()
    assert drop_push_after_contact("Посмотреть можно в любой день с 10:00 до 20:00") == ""
    keep = drop_push_after_contact(
        "Посмотреть можно в любой день с 10:00 до 20:00",
        allow_invite=True,
    )
    assert "10:00" in keep
    assert "complaint" in store.HARD_PAUSE
    assert "call" not in store.HARD_PAUSE
    assert "handoff" in store.HARD_PAUSE  # Передача останавливает ответы до сотрудника.


def test_alert_always_has_button():
    from bot.alerts import take_keyboard
    from bot.crm import _ensure_token

    chat_btn = take_keyboard("ab12", "chat")
    assert chat_btn["inline_keyboard"][0][0]["text"] == "✍️ Беру"
    assert chat_btn["inline_keyboard"][0][0]["callback_data"] == "take:ab12"
    call_btn = take_keyboard("ab12", "call")
    assert call_btn["inline_keyboard"][0][0]["text"] == "📞 Звоню"
    alert = {}
    token = _ensure_token(alert)
    assert len(token) == 8
    assert alert["token"] == token
    assert _ensure_token(alert) == token


def test_now_call():
    from bot.human import for_chat, soften_now_call

    cut = soften_now_call("Принял, сейчас наберём")
    assert "сейчас" not in cut.lower()
    assert "ближайшее время" in cut.lower()
    assert "наберём" in cut.lower() or "наберем" in cut.lower()
    start = soften_now_call("Сейчас наберу")
    assert start.startswith("В ближайшее время")
    after = soften_now_call("Наберу вас сейчас")
    assert "сейчас" not in after.lower()
    assert "ближайшее время" in after.lower()
    keep = soften_now_call("В продаже сейчас нет")
    assert keep == "В продаже сейчас нет"
    chat = for_chat("Принял, сейчас наберём")
    assert "сейчас" not in chat.lower()
    assert "ближайшее время" in chat.lower()


def test_where_choice():
    from bot.human import drop_where_choice, for_chat

    raw = (
        "Можно подъехать и посмотреть машину лично. "
        "Где вам удобнее, у нас в наличии до 20:00 ежедневно, мы на Автозаводской 18"
    )
    cut = drop_where_choice(raw)
    assert "где вам удобнее" not in cut.lower()
    assert "автозаводской" in cut.lower()
    assert "подъехать" in cut.lower()
    chat = for_chat(raw)
    assert "где вам удобнее" not in chat.lower()
    assert "с 10:00 до 20:00" in chat
    assert for_chat("посмотреть можно в любой день до 20:00").lower().count("10:00") == 1
    assert "с 10:00 до 20:00" in for_chat("работаем ежедневно с 10:00 до 20:00")


def test_weekday_hours():
    from bot.human import drop_push_after_contact, soften_weekday_wait
    from bot.nudge import asked_our_hours_day, about_our_call

    msg = (
        "Вы когда наберёте с оценкой, торгом и ставкой и условия по кредиту "
        "с разницей? Пн?"
    )
    assert asked_our_hours_day(msg)
    assert about_our_call(msg)
    assert asked_our_hours_day("В понедельник работаете?")
    assert not asked_our_hours_day("мне удобно только в понедельник, давайте тогда")
    assert not asked_our_hours_day("в понедельник приеду")
    assert not asked_our_hours_day("за 16 млн какой пробег?")
    bad = soften_weekday_wait(
        "Пн подходит, наберу в этот день",
        asked_our=True,
        about_call=True,
    )
    assert "каждый день" in bad.lower()
    assert "пн подходит" not in bad.lower()
    assert "ближайшее время" in bad.lower()
    good = (
        "Работаем каждый день с 10:00 до 20:00, ждать понедельника не нужно. "
        "В ближайшее время наберу"
    )
    assert soften_weekday_wait(good, asked_our=True, about_call=True) == good
    keep = soften_weekday_wait(
        "Хорошо, в понедельник ждём",
        asked_our=False,
        about_call=False,
    )
    assert "понедельник" in keep.lower()
    held = drop_push_after_contact(
        "Работаем каждый день с 10:00 до 20:00. В ближайшее время наберу",
        allow_call=True,
    )
    assert "набер" in held.lower()
    stripped = drop_push_after_contact(
        "Работаем каждый день с 10:00 до 20:00. В ближайшее время наберу"
    )
    assert "набер" not in stripped.lower()


def test_merge_user_chunks():
    from bot.main import merge_user_chunks

    hist = [{"role": "assistant", "content": "напишите номер"}]
    out = merge_user_chunks(hist, ["+79502292544"])
    assert out[-1] == {"role": "user", "content": "+79502292544"}
    again = merge_user_chunks(out, ["+79502292544"])
    assert again == out
    merged = merge_user_chunks(out, ["привет", "+79502292544"])
    assert merged[-1]["content"] == "привет\n+79502292544"
    assert pretty_phone("79001112233") == "+7 900 111-22-33"


def test_reasons():
    assert wants_call("перезвоните мне")
    assert not wants_call("Это вы мне звонили")
    assert asks_about_call("Это вы мне звонили")
    assert asks_about_call("Вы звонили")
    assert not asks_about_call("какая цена")
    assert wants_person("дайте живого человека")
    assert is_complaint("это развод")
    called = brief_from_history(
        [
            {"role": "user", "content": "мой 8 900 111-22-33"},
            {"role": "assistant", "content": "Принял, в ближайшее время наберу"},
            {"role": "user", "content": "Это вы мне звонили"},
        ],
        "call",
    )
    assert "звон" in called.lower()


def test_alert_text():
    text = format_alert(
        {
            "wait": "call",
            "name": "Иван",
            "phone": "79001112233",
            "car": "BMW X6 2024",
            "channel": "Авито",
            "reason": "phone",
            "brief": "Про ДТП и кузов, хочет на осмотр. ДТП не было, кузов не чинили. Показ сегодня после 16, Автозаводская 18.",
            "lead_url": "https://divomotors.amocrm.ru/leads/detail/1",
        },
        0,
    )
    assert "Ждёт звонка" in text
    assert "BMW X6 2024" in text
    assert "+7 900 111-22-33" in text
    assert "Авито" in text
    assert "Контекст:" in text
    assert "Клиент:" not in text.split("Контекст:")[-1]
    assert "Никита:" not in text
    assert "ДТП не было" in text
    assert "Автозаводская 18" in text
    assert "Диалог:" not in text
    assert "перезвоните" not in text
    assert "Пиши как Никита" not in text
    assert "уже сказали" not in text
    assert "👉" not in text
    assert "толщиномер" not in text
    assert "микрон" not in text
    follow = format_alert({"wait": "call", "car": "X6", "reason": "phone"}, 15)
    assert "15 мин" in follow
    assert "остывает" in follow
    assert "ждёт звонка" in follow.splitlines()[0]
    hour = format_alert({"wait": "chat", "car": "X6", "reason": "handoff"}, 60)
    assert "1 час" in hour
    assert "ждёт ответ в чате" in hour.splitlines()[0]
    complain = format_alert(
        {"wait": "call", "car": "X6", "reason": "complaint", "phone": "79001112233"},
        15,
    )
    assert "жалоба" in complain.splitlines()[0]
    assert "ждёт звонка" in complain.splitlines()[0]
    ping5 = format_alert(
        {
            "wait": "call",
            "name": "Иван",
            "phone": "79001112233",
            "car": "BMW X6 2024",
            "channel": "Авито",
            "reason": "phone",
            "brief": "Про ДТП и кузов, хочет на осмотр. ДТП не было, кузов не чинили. Показ сегодня после 16, Автозаводская 18.",
            "lead_url": "https://divomotors.amocrm.ru/leads/detail/1",
        },
        5,
    )
    assert "5 мин" in ping5
    assert "всё ещё ждёт звонка" in ping5
    assert "+7 900 111-22-33" in ping5
    assert "ДТП не было" in ping5
    assert "Автозаводская 18" in ping5
    assert ping5.splitlines()[0] != text.splitlines()[0]
    media = format_alert(
        {
            "wait": "chat",
            "name": "Алексей",
            "car": "Tank 300",
            "channel": "Авито",
            "reason": "media",
            "media_kind": "фото",
            "phone": "79786991500",
            "lead_url": "https://divomotors.amocrm.ru/leads/detail/1",
            "brief": "Вопрос цены, просил автотеку. Хочет на осмотр.",
        },
        0,
    )
    assert "chat_id" not in media.lower()
    assert "av:u2i" not in media
    assert "Последнее:" not in media
    assert "Нужно отправить фото" in media
    assert "📷" in media
    assert "▪️ <b>Авто:</b>" in media
    assert "▪️ <b>Клиент:</b>" in media
    assert "▪️ <b>Телефон:</b>" in media
    assert "▪️ <b>Канал:</b>" in media
    assert "▪️ <b>Повод:</b>" in media
    assert "▪️ <b>Сделка:</b>" in media
    assert "▪️ <b>Контекст:</b>" in media
    assert "клиент просит фото" in media
    assert "Вопрос цены" in media
    buyer = format_alert(
        {
            "wait": "chat",
            "name": "Роман",
            "car": "FAW Bestune NAT",
            "channel": "Авито",
            "reason": "aftersale",
            "existing_buyer": True,
            "phone": "79001112233",
            "brief": "Уже покупал у нас. Вопрос по залогу.",
        },
        0,
    )
    assert "Наш клиент, уже покупал" in buyer
    assert "уже покупал у нас" in buyer
    assert "сервисный вопрос" in buyer
    assert "Роман" in buyer
    assert "Крыма" not in media
    from bot.alerts import with_media_brief

    merged = with_media_brief("Вопрос цены, просил автотеку.", "фото")
    assert merged.startswith("Вопрос цены")
    assert "Нужно отправить фото" in merged
    assert with_media_brief(merged, "фото") == merged
    from bot.alerts import media_context, media_where

    video_hist = [
        {"role": "user", "content": "какую цену можете дать"},
        {"role": "assistant", "content": "Цена 2 150 000, торг обсудим при осмотре"},
        {
            "role": "user",
            "content": "Перед дорогой из Краснодара скиньте подробное видео",
        },
        {
            "role": "assistant",
            "content": "Напишите телефон и Telegram или WhatsApp, коллега пришлёт видео",
        },
        {"role": "user", "content": "+79192863777 Максим (телеграмм)"},
    ]
    assert media_where(video_hist) == "в Telegram"
    video_ctx = media_context(video_hist, "видео")
    assert "Вопрос цены" in video_ctx
    assert "Видео в Telegram" in video_ctx
    video_card = format_alert(
        {
            "wait": "chat",
            "name": "Максим",
            "car": "FAW Bestune NAT 2023",
            "channel": "Авито",
            "reason": "media",
            "media_kind": "видео",
            "phone": "79192863777",
            "url": "https://avito.ru/moskva/avtomobili/faw_bestune_nat_at_2023_6_798_km_8323968508",
            "brief": video_ctx,
        },
        0,
    )
    assert "Нужно отправить видео" in video_card
    assert "📷" in video_card
    assert "▪️ <b>Авто:</b> FAW Bestune NAT 2023" in video_card
    assert "▪️ <b>Клиент:</b> Максим" in video_card
    assert "▪️ <b>Телефон:</b> +7 919 286-37-77" in video_card
    assert "▪️ <b>Канал:</b> Авито" in video_card
    assert "клиент просит видео" in video_card
    assert "▪️ <b>Объявление:</b> https://avito.ru/moskva/avtomobili/faw_bestune_nat_at_2023_6_798_km_8323968508" in video_card
    assert "Сделка:" not in video_card
    assert "chat_id" not in video_card.lower()
    assert "Последнее:" not in video_card
    keys = take_keyboard("tok", "chat")
    assert keys["inline_keyboard"][0][0]["text"] == "✍️ Беру"
    thread = compact_thread(
        [
            {"role": "user", "content": "привет"},
            {"role": "assistant", "content": "я Никита"},
            {"role": "user", "content": "номер 8900"},
        ]
    )
    assert thread[-1][0] == "Клиент"
    brief = brief_from_history(
        [
            {"role": "user", "content": "битая была?"},
            {"role": "assistant", "content": "Добрый день, DIVO Motors, Никита, слушаю вас."},
            {"role": "assistant", "content": "ДТП не было, кузов не чинили."},
            {"role": "user", "content": "когда можно посмотреть?"},
            {
                "role": "assistant",
                "content": "Могу показать сегодня после 16, Автозаводская 18.",
            },
            {
                "role": "assistant",
                "content": "По микронам снимем видео толщиномером и пришлём в WhatsApp. Живой менеджер нужен для точных цифр.",
            },
        ],
        "phone",
    )
    assert "Клиент:" not in brief
    assert "Никита:" not in brief
    assert "про дтп" in brief.lower()
    assert "осмотр" in brief.lower()
    # Что мы уже ответили клиенту, в пуш не тащим: менеджер видит это в чате.
    assert "ДТП не было" not in brief
    assert "Автозаводская" not in brief
    assert "толщиномер" not in brief
    assert "микрон" not in brief.lower()
    assert "WhatsApp" not in brief
    assert "живой менеджер" not in brief.lower()
    assert "Крылатской" not in brief
    assert "уже сказали" not in brief
    assert "слушаю вас" not in brief.lower()
    credit = brief_from_history(
        [
            {"role": "user", "content": "в кредит продаете?"},
            {
                "role": "assistant",
                "content": "Эти автомобили продаём за наличный расчёт. Напишите контактный телефон, обсудим по звонку.",
            },
            {"role": "user", "content": "нет всей суммы, хочу в кредит"},
        ],
        "phone",
    )
    assert "Клиент:" not in credit
    assert "хочет в кредит" in credit.lower()
    assert "наличный расчёт" not in credit
    assert "контактный телефон" not in credit.lower()
    trade = brief_from_history(
        [
            {"role": "user", "content": "Здравствуйте обмен интересует?"},
            {
                "role": "assistant",
                "content": "Добрый день! Мы принимаем автомобили в трейд-ин. Окончательные условия с радостью обсудим у нас в автосалоне, после осмотра автомобиля. Когда готовы подъехать на оценку?",
            },
            {"role": "user", "content": "Договорились"},
            {"role": "user", "content": "До 8 млн только моя доплата"},
            {
                "role": "assistant",
                "content": "Хорошо, понял. Подскажите марку и год своей машины, или дайте ссылку на объявление, если продаёте где-то.",
            },
            {
                "role": "assistant",
                "content": "Вижу вашу ссылку, это V-класс 2017, 187 тысяч км. Доплату до 8 млн по G-классу понял. Напишите номер, наберу, обсудим обмен",
            },
        ],
        "handoff",
    )
    assert "интересует обмен" in trade.lower()
    assert "v-класс" in trade.lower()
    assert "2017" in trade
    assert "187" in trade
    assert "8 млн" in trade
    assert "принимаем" not in trade.lower()
    assert "с радостью" not in trade.lower()
    assert "окончательные условия" not in trade.lower()
    assert "хорошо, понял" not in trade.lower()
    assert "подскажите" not in trade.lower()
    assert "когда готовы" not in trade.lower()
    assert "напишите номер" not in trade.lower()
    keys = take_keyboard("abcd1234", "call")
    assert keys["inline_keyboard"][0][0]["callback_data"] == "take:abcd1234"
    taken = format_taken({"wait": "call", "car": "X6", "reason": "phone"}, "Максим", "14:51")
    assert "Связались" in taken
    assert "Максим" in taken
    assert "14:51" in taken


def test_prior_thread():
    from bot.avito_loop import PRIOR_GAP_SEC, had_prior_correspondence, is_noise, message_text

    now = 1_800_000_000
    fresh = [
        {"direction": "in", "created": now - 20, "content": {"text": "ещё актуально?"}},
        {"direction": "in", "created": now, "content": {"text": "и цена?"}},
    ]
    assert had_prior_correspondence(fresh, now) is False
    with_out = fresh + [{"direction": "out", "created": now - 5, "content": {"text": "да"}}]
    assert had_prior_correspondence(with_out, now) is True
    old = [
        {"direction": "in", "created": now - PRIOR_GAP_SEC - 10, "content": {"text": "привет"}},
        {"direction": "in", "created": now, "content": {"text": "ну что?"}},
    ]
    assert had_prior_correspondence(old, now) is True
    system_only = [{"type": "system", "direction": "out", "created": now - 9}]
    assert had_prior_correspondence(fresh + system_only, now) is False
    stub = {
        "direction": "in",
        "type": "text",
        "created": now - 9,
        "content": {
            "text": "Сообщение не поддерживается. Пожалуйста, перейдите в Авито мессенджер"
        },
    }
    assert is_noise(stub) is True
    assert message_text(stub) == ""
    assert had_prior_correspondence(fresh + [stub], now) is False


def test_widget_score():
    from bot import crm
    assert crm.amo_client.score_widget_lead('Bora', peer='Дмитрий', from_name='Дмитрий', car='Bora') == 0


def test_widget_picks_chat_not_newer_twin():
    from bot import crm
    # Neither same name nor matching listing is a customer identity.
    assert crm.amo_client.choose_widget_lead([
        {'score': 200, 'item_id': '123', 'from_name': 'Дмитрий', 'lead': {'id': 1}}
    ], item_id='123', peer='Дмитрий') is None


def test_amo_owner():
    import sys
    from pathlib import Path

    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from amo_client import KNOWN_USERS, match_amo_user

    assert match_amo_user(KNOWN_USERS, tg_id=435207481, first="Максим") == 9490530
    assert match_amo_user(KNOWN_USERS, first="Никита", username="Nikita_Yamenskii") == 13334858
    assert match_amo_user(KNOWN_USERS, first="Evgeniy") == 13180098
    assert match_amo_user(KNOWN_USERS, first="Эльзар") == 13835174
    assert match_amo_user(KNOWN_USERS, first="El’zar") == 13835174
    assert match_amo_user(KNOWN_USERS, first="El'zar") == 13835174
    assert match_amo_user(KNOWN_USERS, tg_id=434232049, first="El’zar") == 13835174
    assert match_amo_user(KNOWN_USERS, first="El’zar", username="Elzar_Asadzade") == 13835174
    assert match_amo_user(KNOWN_USERS, username="Elzar_Asadzade") == 13835174
    assert match_amo_user(KNOWN_USERS, last="Asadzade") == 13835174
    assert match_amo_user(KNOWN_USERS, first="Nazar") == 14181846
    assert match_amo_user(KNOWN_USERS, tg_id=558228956, first="U") == 14181846
    assert match_amo_user(KNOWN_USERS, first="U") is None
    assert match_amo_user(KNOWN_USERS, first="Кто-то") is None


def test_llm_pause_reason():
    import sys
    from pathlib import Path

    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    from bot.main import is_llm_pause_reason

    assert is_llm_pause_reason("эскалация: llm") is True
    assert is_llm_pause_reason("LLM недоступен") is True
    assert is_llm_pause_reason("эскалация: phone") is False
    assert is_llm_pause_reason("команда владельца") is False


def test_llm_outage_not_a_group_alert():
    from bot.crm import _start_alert, dismiss_llm_alert
    from bot import store

    doc = {"chat_id": "av:x", "crm": {}}
    _start_alert(
        doc,
        {"reason": "llm", "phone": "", "name": "Максим", "car": "Durango"},
        True,
    )
    assert not (doc.get("crm") or {}).get("alert")
    _start_alert(
        doc,
        {"reason": "llm", "phone": "79001112233", "name": "Максим"},
        True,
    )
    assert not (doc.get("crm") or {}).get("alert")

    docs = {}

    def load(cid):
        return docs.setdefault(
            str(cid),
            {
                "chat_id": str(cid),
                "crm": {
                    "alert": {
                        "reason": "llm",
                        "active": True,
                        "nags": True,
                        "snap": {},
                    }
                },
            },
        )

    old_load, old_save = store.load_doc, store.save_doc
    store.load_doc = load
    store.save_doc = lambda cid, data: docs.__setitem__(str(cid), data)
    try:
        dismiss_llm_alert("av:x")
        alert = docs["av:x"]["crm"]["alert"]
        assert alert["active"] is False
        assert alert["nags"] is False
    finally:
        store.load_doc = old_load
        store.save_doc = old_save


def test_pings():
    started = at(14, 0)
    assert next_ping(started, [], now=at(14, 0)) == 0
    assert next_ping(started, [0], now=at(14, 4)) is None
    assert next_ping(started, [0], now=at(14, 5)) == 5
    assert next_ping(started, [0, 5], now=at(14, 10)) == 10
    assert next_ping(started, [0, 5, 10], now=at(14, 15)) == 15
    assert next_ping(started, [0, 5, 10, 15], now=at(14, 20)) is None
    assert next_ping(started, [0, 5, 10, 15], now=at(14, 30)) == 30
    assert next_ping(started, [0, 5, 10, 15, 30], now=at(14, 59)) is None
    assert next_ping(started, [0, 5, 10, 15, 30], now=at(15, 0)) == 60
    assert next_ping(started, [0, 5, 10, 15, 30, 60], now=at(16, 0)) is None
    assert next_ping(started, [], now=at(21, 0)) == 0
    assert next_ping(started, [0], now=at(21, 0)) is None
    assert next_ping(at(8, 33), [], now=at(8, 33)) == 0
    late = at(19, 58)
    assert next_ping(late, [0], now=at(20, 3)) is None
    morning = datetime(2026, 9, 15, 10, 5, tzinfo=MSK)
    assert next_ping(late, [0], now=morning) == 5


def test_nudge_step_cooldown():
    """Шаг 2 не должен уйти через минуту после шага 1, даже если дедлайн шага 2 уже прошёл."""
    from datetime import datetime, timedelta
    from zoneinfo import ZoneInfo

    from bot import nudge as n

    frozen = datetime(2026, 9, 16, 12, 0, tzinfo=ZoneInfo("Europe/Moscow"))
    orig = n.now_msk
    n.now_msk = lambda: frozen
    try:
        asked = (frozen - timedelta(hours=20)).isoformat(timespec="seconds")
        # Счётчик есть, метки касания нет: наутро шаг 2 иначе уходит сразу.
        assert n.ready_to_send({"waiting": True, "count": 1, "asked_at": asked}) == 0
        meta = {
            "waiting": True,
            "count": 1,
            "asked_at": asked,
            "nudged_at": frozen.isoformat(timespec="seconds"),
        }
        assert n.ready_to_send(meta) == 0
        meta["nudged_at"] = (frozen - timedelta(hours=3)).isoformat(timespec="seconds")
        assert n.ready_to_send(meta) == 2
    finally:
        n.now_msk = orig


def test_nudge_after_hours():
    from bot.nudge import due_at

    last = datetime(2026, 9, 14, 21, 31, tzinfo=MSK)
    due = due_at(last, 1)
    assert due.year == 2026 and due.month == 9 and due.day == 15
    assert due.hour == 10 and due.minute == 0
    edge = datetime(2026, 9, 14, 19, 50, tzinfo=MSK)
    due_edge = due_at(edge, 1)
    assert due_edge.day == 15 and due_edge.hour == 10
    day = datetime(2026, 9, 14, 16, 0, tzinfo=MSK)
    due_day = due_at(day, 1)
    assert due_day.day == 14 and due_day.hour == 16 and due_day.minute == 20


def test_autoru_note_finds_room():
    import sys
    from pathlib import Path

    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from amo_client import autoru_unsorted_lead
    from bot.crm import autoru_note_text

    room = "f6641e06ee1f8dd8b1611c586cfc7c10"
    row = {
        "uid": "u1",
        "source_uid": "amojo:amo.ext.31941682:abc",
        "created_at": 1,
        "metadata": {"from": room, "client": {}},
        "_embedded": {"leads": [{"id": 45985223}]},
    }
    avito = {
        "uid": "u2",
        "source_uid": "amojo:avito:zzz",
        "metadata": {"from": room},
        "_embedded": {"leads": [{"id": 1}]},
    }
    assert autoru_unsorted_lead([avito, row], room) == 45985223
    assert autoru_unsorted_lead([row], "deadbeef") is None
    older = dict(row)
    older["created_at"] = 100
    older["_embedded"] = {"leads": [{"id": 10}]}
    newer = dict(row)
    newer["created_at"] = 200
    newer["uid"] = "u3"
    newer["_embedded"] = {"leads": [{"id": 20}]}
    assert autoru_unsorted_lead([newer, older], room) is None  # Не выбирать из двух связей по возрасту.
    assert autoru_note_text("client", "  битая\nили нет ") == "Клиент:   битая\nили нет "  # Переписка сохраняется без перефразирования.
    assert autoru_note_text("bot", "ссылка") == "Бот: ссылка"


def test_autoru_prior():
    from bot.autoru import is_offer_room, listing_from_offer, source_id
    from bot.autoru_loop import (
        PRIOR_GAP_SEC,
        created_of,
        had_prior_correspondence,
        is_out,
        message_text,
        we_sell,
    )

    me = "dealer-hash"
    now = 1_800_000_000
    iso = "2026-09-14T12:00:00.000Z"
    assert created_of({"created": iso}) > 1_700_000_000
    assert is_out({"me": True, "author": me}, me) is True
    assert is_out({"is_me": True, "author": "other"}, me) is True
    assert is_out({"author": "client"}, me) is False
    assert is_offer_room({"room_type": "ROOM_TYPE_OFFER"}) is True
    assert is_offer_room({"room_type": "ROOM_TYPE_TECH_SUPPORT"}) is False

    offer = {
        "id": "111-abc",
        "car_info": {"mark_info": {"name": "BMW"}, "model_info": {"name": "X5"}},
        "documents": {"year": 2020},
        "price_info": {"price": 5400000},
        "url": "https://auto.ru/cars/used/sale/bmw/x5/111-abc/",
    }
    listing = listing_from_offer(offer)
    assert listing["title"] == "BMW X5 2020"
    assert "5 400 000" in listing["price"]

    room = {
        "room_type": "ROOM_TYPE_OFFER",
        "subject": {"offer": {"source": {"id": "111-abc"}}},
    }
    assert source_id(room) == "111-abc"
    own = {"111-abc": listing}
    assert we_sell(room, own, {"foreign": []}) is True
    hashed = {
        "room_type": "ROOM_TYPE_OFFER",
        "subject": {"offer": {"source": {"id": "111-otherhash"}}},
    }
    assert we_sell(hashed, own, {"foreign": []}) is True
    buyer = {
        "room_type": "ROOM_TYPE_OFFER",
        "subject": {"offer": {"source": {"id": "999-zzz"}}},
    }
    assert we_sell(buyer, own, {"foreign": ["999-zzz"]}) is False
    assert we_sell(buyer, own, {"foreign": []}) is False

    fresh = [
        {
            "author": "client",
            "created": now - 20,
            "payload": {"content_type": "TEXT_PLAIN", "value": "ещё актуально?"},
        },
        {
            "author": "client",
            "created": now,
            "payload": {"content_type": "TEXT_PLAIN", "value": "и цена?"},
        },
    ]
    assert had_prior_correspondence(fresh, now, me) is False
    with_out = fresh + [
        {
            "author": me,
            "me": True,
            "created": now - 5,
            "payload": {"content_type": "TEXT_PLAIN", "value": "да"},
        }
    ]
    assert had_prior_correspondence(with_out, now, me) is True
    old = [
        {
            "author": "client",
            "created": now - PRIOR_GAP_SEC - 10,
            "payload": {"content_type": "TEXT_PLAIN", "value": "привет"},
        },
        {
            "author": "client",
            "created": now,
            "payload": {"content_type": "TEXT_PLAIN", "value": "ну что?"},
        },
    ]
    assert had_prior_correspondence(old, now, me) is True
    ad = {
        "author": "client",
        "created": now - 9,
        "payload": {"content_type": "TEXT_HTML", "value": "<p>отчёт</p>"},
        "properties": {"type": "ADV_FREE_REPORT"},
    }
    assert had_prior_correspondence(fresh + [ad], now, me) is False
    assert message_text(fresh[0], me) == "ещё актуально?"
    assert message_text(with_out[-1], me) == ""

    from bot.crm import _source_enum, snapshot

    snap = snapshot("ar:room1", [{"role": "user", "content": "привет"}], "handoff")
    assert snap["channel"] == "Авто.ру"
    assert _source_enum(snap) == 1641533


def test_focus_autoru():
    from bot.avito_match import focus_block

    text = focus_block("BMW X5 2020", "5 400 000 ₽", "https://auto.ru/x", channel="Авто.ру")
    assert "объявлению Авто.ру" in text
    assert "BMW X5 2020" in text
    g = focus_block(
        "Mercedes-Benz G-класс AMG 4.0 AT, 2021, 42 520 км",
        "14 100 000",
    )
    if "Это машина из стока" in g:
        assert "уже на этом объявлении" in g


def test_listing_context_cleanup():
    from bot.human import drop_dead_closer, drop_logistics_lecture, for_chat, split_bubbles
    from bot import prompt

    raw = (
        "Наугад не скажу, тема логистики и пошлин не моя. "
        "Если интересно по машинам, что есть у нас в наличии. Обращайтесь"
    )
    assert "логистик" not in drop_logistics_lecture(raw).lower()
    cut = for_chat(raw)
    assert "наугад" not in cut.lower()
    assert "пошлин" not in cut.lower()
    assert "обращайтесь" not in cut.lower()
    bubbles = split_bubbles(
        "Этот бензиновый. Дизельного гелика сейчас нет.\n\n"
        "Наугад не скажу, тема логистики и пошлин не моя. Обращайтесь"
    )
    assert len(bubbles) == 1
    assert "бензиновый" in bubbles[0].lower()
    assert "пошлин" not in bubbles[0].lower()
    keep = drop_dead_closer("Машина в наличии, можно приехать посмотреть")
    assert "наличии" in keep.lower()
    from unittest.mock import patch
    # Проверка не зависит от проданной машины в постоянно обновляемом стоке.
    with patch.object(prompt, '_read', side_effect=lambda rel: 'TEST_STOCK_SENTINEL' if rel.startswith('KB/сток') else ''):
        built = prompt.build()
        quiet = prompt.build(with_stock=False)
    assert 'Машину задаёт привязанное объявление' in built
    assert 'Машину задаёт привязанное объявление' in quiet
    assert 'TEST_STOCK_SENTINEL' in built
    assert 'TEST_STOCK_SENTINEL' not in quiet


def test_avito_history_and_shot():
    from bot.avito_loop import (
        SHOT_IDS,
        history_from_messages,
        is_noise,
        is_shot_chat,
        message_text,
    )
    from bot.human import drop_regreeting

    vlad = [
        {"created": 6, "direction": "in", "type": "text", "content": {"text": "По автотеке что там?"}},
        {
            "created": 5,
            "direction": "out",
            "type": "text",
            "content": {"text": "Косметический окрас крыла. Напишите номер"},
        },
        {"created": 4, "direction": "in", "type": "text", "content": {"text": "Страховка?"}},
        {
            "created": 3,
            "direction": "in",
            "type": "text",
            "content": {"text": "Крыла или арки? По автотеке что там с ним, ДТП?"},
        },
        {
            "created": 2,
            "direction": "out",
            "type": "text",
            "content": {"text": "Добрый день! Один косметический окрас крыла."},
        },
        {
            "created": 1,
            "direction": "in",
            "type": "text",
            "content": {"text": "Привет! Он в родном окрасе?"},
        },
    ]
    turns, pending, cursor = history_from_messages(vlad)
    assert pending == ["По автотеке что там?"]
    assert cursor == 5
    assert [m["role"] for m in turns] == ["user", "assistant", "user", "assistant"]
    assert "Страховка?" in turns[2]["content"]
    assert "Добрый день" in turns[1]["content"]

    prem = [
        {"created": 9, "direction": "in", "type": "text", "content": {"text": "До 8 млн только моя доплата"}},
        {"created": 8, "direction": "in", "type": "text", "content": {"text": "Здравствуйте да актуально"}},
        {
            "created": 7,
            "direction": "in",
            "type": "system",
            "content": {"text": "[Системное сообщение] Мы аккуратно напомнили собеседнику о диалоге."},
        },
        {
            "created": 6,
            "direction": "out",
            "type": "system",
            "content": {"text": "[Системное сообщение] Здравствуйте! Вам ещё актуально объявление?"},
        },
        {"created": 5, "direction": "out", "type": "text", "content": {"text": "Когда готовы подъехать на оценку?"}},
        {"created": 4, "direction": "in", "type": "text", "content": {"text": "Договорились"}},
        {
            "created": 3,
            "direction": "out",
            "type": "text",
            "content": {"text": "Добрый день! Мы принимаем автомобили в трейд-ин."},
        },
        {"created": 2, "direction": "in", "type": "link", "content": {}},
        {"created": 1, "direction": "in", "type": "text", "content": {"text": "Здравствуйте обмен интересует?"}},
    ]
    assert is_noise(prem[2]) is True
    assert is_noise(
        {"type": "text", "direction": "in", "content": {"text": "Сообщение удалено"}}
    )
    assert (
        message_text(
            {"type": "text", "direction": "in", "content": {"text": "Сообщение удалено"}}
        )
        == ""
    )
    assert message_text(prem[2]) == ""
    turns, pending, cursor = history_from_messages(prem)
    assert pending == ["Здравствуйте да актуально", "До 8 млн только моя доплата"]
    assert cursor == 5
    assert not any("актуально объявление" in (m.get("content") or "") for m in turns)
    assert turns[0]["content"].startswith("Здравствуйте обмен")
    assert "Клиент прислал ссылку" in turns[0]["content"]

    item_msg = {
        "created": 2,
        "direction": "in",
        "type": "item",
        "content": {
            "item": {
                "title": "Hyundai Creta 1.6 AT, 2020, 109 000 км",
                "price_string": "1 590 000 ₽",
                "item_url": "https://avito.ru/lesnoy_gorodok/avtomobili/hyundai_creta_1.6_at_2020_109_000_km_8172403370",
            }
        },
    }
    assert "Hyundai Creta" in message_text(item_msg)
    assert "1 590 000" in message_text(item_msg)
    creta = [
        {"created": 1, "direction": "in", "type": "text", "content": {"text": "Здравствуйте! Обмен интересует вас?"}},
        item_msg,
        {
            "created": 3,
            "direction": "out",
            "type": "text",
            "content": {"text": "Добрый день! Да, обмен готовы рассмотреть."},
        },
        {"created": 4, "direction": "in", "type": "text", "content": {"text": "Дистанционно"}},
    ]
    turns, pending, cursor = history_from_messages(creta)
    assert pending == ["Дистанционно"]
    assert "Клиент прислал объявление" in turns[0]["content"]
    assert "Hyundai Creta" in turns[0]["content"]

    turns, pending, cursor = history_from_messages(
        [
            vlad[1],
            vlad[2],
            vlad[3],
            vlad[4],
            vlad[5],
            {
                "created": 6,
                "direction": "in",
                "type": "system",
                "content": {"text": "Сообщение не поддерживается"},
            },
        ]
    )
    assert pending == []
    assert cursor == 6

    voice = {
        "created": 10,
        "direction": "in",
        "type": "voice",
        "content": {"voice": {"voice_id": "59f592da-11d5-4fec-bd55-44fe76116685"}},
    }
    assert message_text(voice) == "Клиент прислал голосовое"
    turns, pending, cursor = history_from_messages(
        [
            {
                "created": 8,
                "direction": "in",
                "type": "text",
                "content": {"text": "Подскажите какие были ремонты серьезные?"},
            },
            {
                "created": 9,
                "direction": "out",
                "type": "text",
                "content": {"text": "ДТП не было, кузов не чинили"},
            },
            voice,
        ]
    )
    assert pending == ["Клиент прислал голосовое"]
    assert cursor == 9
    assert turns[-1]["role"] == "assistant"

    cid = next(iter(SHOT_IDS))
    assert is_shot_chat({"id": cid, "users": [], "last_message": {}}) is True
    assert is_shot_chat({"id": "u2i-other", "users": [{"id": 1, "name": "Марина"}]}) is False
    assert (
        is_shot_chat(
            {
                "id": "u2i-mikhail",
                "users": [{"id": 1, "name": "Михаил"}, {"id": 206268487, "name": "Диво Моторс"}],
                "last_message": {
                    "direction": "in",
                    "type": "text",
                    "content": {"text": "Цена реальная?"},
                },
            }
        )
        is True
    )
    assert drop_regreeting("Добрый день! По автотеке вот ссылка") == "По автотеке вот ссылка"
    assert drop_regreeting("Здравствуйте. DIVO MOTORS, Никита. Крыло в окрасе") == "Крыло в окрасе"
    assert drop_regreeting("По автотеке что там?") == "По автотеке что там?"
    assert drop_regreeting("Добрый день!") == ""
    only_in = [
        {
            "created": 1,
            "direction": "in",
            "type": "text",
            "content": {"text": "Здравствуйте, я с другого города"},
        },
        {
            "created": 2,
            "direction": "in",
            "type": "text",
            "content": {"text": "Цена реальная?"},
        },
    ]
    turns, pending, cursor = history_from_messages(only_in)
    assert turns == []
    assert pending == ["Здравствуйте, я с другого города", "Цена реальная?"]
    assert cursor == 0
    assert is_shot_chat(
        {
            "id": "u2u-GgGsxybRa8lF_hT4SUeHzw",
            "users": [{"id": 1, "name": "Михаил"}],
            "last_message": {
                "direction": "in",
                "type": "text",
                "content": {"text": "Цена реальная?"},
            },
        }
    )


def test_dialog_ids():
    from bot.store import is_dialog_id

    assert is_dialog_id(123)
    assert is_dialog_id("-1001")
    assert is_dialog_id("av:u2i-abc")
    assert is_dialog_id("ar:room1")
    assert is_dialog_id("autoteka") is False


def test_tradein_vin_phone():
    from bot.human import (
        client_listing,
        drop_reask_listing,
        drop_tradein_menu,
        for_chat,
        with_vin_phone,
        wants_remote_eval,
    )
    from bot import prompt

    dump = (
        "Хорошо. Напишите, пожалуйста, VIN своего автомобиля для загрузки "
        "истории, а если VIN нет под рукой. Ссылку на объявление или марку, "
        "модель и год"
    )
    cut = drop_tradein_menu(dump)
    assert "VIN" in cut
    assert "ссылк" not in cut.lower()
    assert "марку" not in cut.lower()
    chat = for_chat(dump)
    assert "ссылк" not in chat.lower()
    assert "марку" not in chat.lower()
    with_phone = with_vin_phone(cut)
    assert "телефон" in with_phone.lower()
    assert with_phone.lower().count("напишите") == 1
    already = with_vin_phone(
        "Напишите, пожалуйста, VIN код автомобиля для загрузки истории "
        "и контактный телефон для обратной связи"
    )
    assert already.count("телефон") == 1
    later = drop_tradein_menu("Напишите ссылку на объявление или марку, модель и год")
    assert "ссылку" in later.lower()
    hist = [
        {
            "role": "user",
            "content": (
                "Здравствуйте! Обмен интересует вас?\n"
                "Клиент прислал объявление: Hyundai Creta 1.6 AT, 2020, 109 000 км"
            ),
        }
    ]
    assert "Hyundai Creta" in client_listing(hist)
    reask = drop_reask_listing("Напишите ссылку на объявление или марку, модель и год")
    assert reask == ""
    assert wants_remote_eval("Дистанционно")
    built = prompt.build()
    assert 'По обмену уточни автомобиль клиента' in built
    assert 'Нет карточки' in built


def test_in_stock_dedupe():
    from bot.human import dedupe_in_stock, strip_in_stock
    from bot.nudge import build_text, history_said_in_stock

    invite = (
        "Алексей, машина у нас в наличии, можно приехать посмотреть вживую. "
        "Мы на Автозаводской 18, ТЦ Ривьера, -2 этаж"
    )
    cut = strip_in_stock(invite)
    assert "наличии" not in cut.lower()
    assert "посмотреть" in cut.lower()
    first = "Добрый день! Да, в наличии. FAW Bestune NAT 2023 года."
    two = dedupe_in_stock([first, invite])
    assert two[0].count("наличии") == 1
    assert "наличии" not in two[1].lower()
    already = dedupe_in_stock(
        ["Машина в наличии, посмотреть можно в любой день с 10:00 до 20:00"],
        already=True,
    )
    assert already
    assert "наличии" not in already[0].lower()
    hist = [
        {"role": "assistant", "content": "да, именно эта машина в наличии и готова к продаже"}
    ]
    assert history_said_in_stock(hist)
    nudge = build_text(
        1, "Максим", "FAW Bestune NAT", asked=False, address=True, said_stock=True
    )
    assert "наличии" not in nudge.lower()
    assert "посмотреть" in nudge.lower()
    assert "Максим," in nudge
    assert "с 10:00 до 20:00" in nudge


def test_tiggo_match_and_messenger():
    from tools.stock_sync import HEADER, warehouse_block
    from bot.avito_match import match_card, focus_block
    from bot.human import drop_paper_talk, drop_max_app, phone_to_messenger, speak_messengers
    from bot.nudge import wants_write_here

    vals = {h: "" for h in HEADER}
    vals["VIN"] = "LVVDB21B0ND229078"
    vals["Марка"] = "Chery"
    vals["Модель"] = "Tiggo 4"
    vals["Год выпуска"] = "2022"
    vals["Цвет"] = "серый"
    vals["Пробег"] = "122 507"
    vals["Автотека"] = "https://autoteka.ru/report/web/uuid/test"
    vals["Окрасы"] = "капот"
    stock = warehouse_block([[vals[h] for h in HEADER]])
    assert "## Chery Tiggo 4 2022" in stock
    assert "LVVDB21B0ND229078" in stock
    hit = match_card(
        "Chery Tiggo 4 1.5 CVT, 2022, 126 219 км",
        "960 000 ₽",
        stock=stock,
    )
    assert hit is None  # Отличающийся пробег не доказывает тот же экземпляр.
    hit = match_card("Chery Tiggo 4 1.5 CVT, 2022, 122 507 км", "960 000 ₽", stock=stock)
    assert hit is not None
    assert "LVVDB21B0ND229078" in (hit.get("VIN") or "")
    focus = focus_block(
        "Chery Tiggo 4 1.5 CVT, 2022, 122 507 км",
        "960 000 ₽",
        stock=stock,
    )
    assert "Это машина из стока" in focus
    assert "не поднимал" not in focus.lower()
    miss = focus_block("Машина с другой планеты 1999")
    assert "не подцепилась" in miss
    assert "VIN в стоке не нашёл" not in miss

    leak = (
        "По этой Chery Tiggo 4 отчёт автотеки я сходу не поднимал, "
        "машину сверяю по стоку. Точной карточки с VIN у меня нет, "
        "по объявлению с Авито. Напишите контактный телефон"
    )
    cut = drop_paper_talk(leak)
    assert "сходу" not in cut.lower()
    assert "сверяю" not in cut.lower()
    assert "карточки" not in cut.lower()
    assert wants_write_here("Здесь напишите пожалуйста. У меня звонки не проходят")
    assert not wants_write_here("Напишите здесь цену")
    msg = phone_to_messenger(
        "Понимаю. Скиньте, пожалуйста, номер телефона, я уточню и напишу сюда же, если звонок неудобен"
    )
    assert "Телеграм" in msg and "Ватсап" in msg
    assert "если звонок" not in msg.lower()
    maxed = drop_max_app("Фото на Макс отправим, номер увидел, зафиксировал")
    assert "макс" not in maxed.lower()
    assert "Телеграм" in maxed and "Ватсап" in maxed
    assert drop_max_app("Максим, напишите номер") == "Максим, напишите номер"
    assert "MAX" not in drop_max_app("Telegram, WhatsApp, MAX")
    spoken = speak_messengers("Пришлём в Telegram или WhatsApp")
    assert "Telegram" not in spoken
    assert "Телеграм или Ватсап" in spoken

    m8_stock = (
        "## GAC M8 2024\n"
        "- VIN: LMGMU1G82R1236593\n"
        "- Марка: GAC\n"
        "- Модель: M8\n"
        "- Пробег: 16 584 км\n"
        "- Цена в объявлении: 4 300 000 руб.\n"
        "- Автотека: https://autoteka.ru/report/web/uuid/test-m8\n"
    )
    m8_stock = m8_stock.replace("16 584 км", "70 200 км")
    m8 = match_card("GAC M8 2.0 AT, 2024, 72 887 км", "3 900 000 ₽", stock=m8_stock)
    assert m8 is None
    m8 = match_card("GAC M8 2.0 AT, 2024, 70 200 км", "3 900 000 ₽", stock=m8_stock)
    assert m8 is not None
    assert "LMGMU1G82R1236593" in (m8.get("VIN") or "")
    assert "Автотека" in (m8.get("raw") or "")

    nat = {h: "" for h in HEADER}
    nat["VIN"] = "LFP8C7PC5P1D70967"
    nat["Марка"] = "FAW"
    nat["Модель"] = "Bestune NAT"
    nat["Год выпуска"] = "2023"
    nat_card = warehouse_block([[nat[h] for h in HEADER]])
    assert "Дизельный отопитель: да" in nat_card
    assert "наличный расчёт" in nat_card.lower() or "наличный расчет" in nat_card.lower()


def test_mercedes_class_not_confused():
    from bot.avito_match import match_card

    stock = (
        "## Mercedes-Benz G-Класс AMG 2021\n"
        "- VIN: W1N4632761X412622\n"
        "- Марка: Mercedes-Benz\n"
        "- Модель: G-Класс AMG\n"
        "- Пробег: 70 284 км\n"
        "- Цена в объявлении: 15 000 000 руб. (наличный расчет, без НДС)\n"
        "- Автотека: https://autoteka.ru/report/web/uuid/91df1c66-fake\n"
        "\n"
        "## Mercedes-Benz S-Класс 2019\n"
        "- VIN: WDD2221861A505798\n"
        "- Марка: Mercedes-Benz\n"
        "- Модель: S-Класс\n"
        "- Пробег: 91 817 км\n"
        "- Цена в объявлении: 7 700 000 руб. (наличный расчет, без НДС)\n"
    )
    v = match_card(
        "Mercedes-Benz V-класс 2.0 AT, 2021, 105 863 км",
        "5 400 000 ₽",
        stock=stock,
    )
    assert v is None
    g = match_card(
        "Mercedes-Benz G-класс AMG 4.0 AT, 2021, 70 284 км",
        "15 000 000 ₽",
        stock=stock,
    )
    assert g is not None
    assert "W1N4632761X412622" in (g.get("VIN") or "")
    s = match_card(
        "Mercedes-Benz S-класс 2.9 AT, 2021, 109 343 км",
        "7 700 000 ₽",
        stock=stock,
    )
    assert s is None
    same = match_card(
        "Mercedes-Benz S-класс 2.9 AT, 2019, 95 000 км",
        "7 700 000 ₽",
        stock=stock,
    )
    assert same is None
    same = match_card("Mercedes-Benz S-класс 2.9 AT, 2019, 91 817 км", "7 700 000 ₽", stock=stock)
    assert same is not None
    assert "WDD2221861A505798" in (same.get("VIN") or "")
    coolray = (
        "## Geely Coolray 2022\n"
        "- VIN: Y4K8622Z3NB905789\n"
        "- Марка: Geely\n"
        "- Модель: Coolray\n"
        "- Пробег: 147 330 км\n"
        "- Цена в объявлении: 1 190 000 руб.\n"
    )
    wrong = match_card(
        "Geely Coolray 1.5 AMT, 2023, 16 217 км",
        "1 650 000 ₽",
        stock=coolray,
    )
    assert wrong is None
    near = match_card(
        "Geely Coolray 1.5 AMT, 2023, 145 000 км",
        "1 200 000 ₽",
        stock=coolray,
    )
    assert near is None
    exact = match_card("Geely Coolray 1.5 AMT, 2022, 147 330 км", "1 200 000 ₽", stock=coolray)
    assert exact is not None


def test_owner_legal():
    from bot.human import drop_owner_legal, for_chat
    from tools.stock_sync import autoteka_lines, speak_owners

    raw = (
        "1 владелец; Автомобилем владело юридическое лицо. "
        "Износ у таких машин, как правило, выше."
    )
    assert speak_owners(raw) == "1 владелец"
    assert speak_owners("Автомобилем владело юридическое лицо.") == ""
    blob = "\n".join(autoteka_lines({"владельцы": raw, "повреждения": "ДТП нет"}))
    assert "1 владелец" in blob
    assert "юридическ" not in blob.lower()
    assert "износ" not in blob.lower()
    chat = for_chat(
        "По этому Cayenne. 2019 год, пробег 81 085 км, "
        "один владелец по учёту юрлицом, окрасов нет"
    )
    assert "юрлиц" not in chat.lower()
    assert "один владелец" in chat.lower()
    assert "окрасов нет" in chat.lower()
    assert "юридическ" not in drop_owner_legal(raw).lower()
    vat = for_chat("Цена на юрлицо с НДС 10 400 000 рублей")
    assert "юрлицо" in vat.lower()
    assert "10 400 000" in vat


def test_no_connection_excuse():
    from bot.human import drop_connection_talk, for_chat

    raw = "Что-то со связью на моей стороне. Повторите, пожалуйста, сообщение"
    assert drop_connection_talk(raw) == ""
    assert "связ" not in for_chat(raw).lower()
    mixed = (
        "Добрый день! Что-то со связью на моей стороне. "
        "Цена 15 000 000 рублей"
    )
    kept = for_chat(mixed)
    assert "связ" not in kept.lower()
    assert "15 000 000" in kept
    assert drop_connection_talk("Тут связь подвисла, сейчас коллега подхватит и ответит вам.") == ""


def test_autoteka_link_hides_damage():
    from bot.human import drop_unasked_damage
    from bot.nudge import asked_damage, asked_report

    ask = "Здравствуйте, можете присылать на автомобиль автотеку"
    hist = [{"role": "user", "content": ask}]
    assert asked_report(hist)
    assert not asked_damage(hist)
    assert asked_damage([{"role": "user", "content": "битая или нет?"}])
    assert asked_damage([{"role": "user", "content": "автотеку скиньте, что там по ДТП?"}])
    link = (
        "Добрый день! Автотека по этой машине: "
        "https://autoteka.ru/report/web/uuid/ff086107-2f20-4318-b316-7157e70b1653?fromSource=preview"
    )
    scare = (
        "По отчёту там 4 ДТП, последнее в январе 2025, есть записи о ремонте, "
        "кузов при этом смотреть на осмотре, по машине видно всё живую"
    )
    assert drop_unasked_damage(scare) == ""
    kept = drop_unasked_damage(link + "\n" + scare)
    assert "autoteka.ru" in kept
    assert "дтп" not in kept.lower()
    assert "ремонт" not in kept.lower()
    assert "живую" not in kept.lower()
    mixed = drop_unasked_damage(
        "Автотека https://autoteka.ru/report/web/uuid/abc, по отчёту 4 ДТП и ремонт"
    )
    assert mixed == "Автотека: https://autoteka.ru/report/web/uuid/abc"
    assert "дтп" not in mixed.lower()


def test_autoteka_missing_used_vs_new():
    from bot.human import fix_buyout_and_report, for_chat
    from tools.stock_sync import HEADER, autoteka_field, is_new_import

    used = {h: "" for h in HEADER}
    used["VIN"] = "LB37852DXPS090220"
    used["Марка"] = "Geely"
    used["Модель"] = "Monjaro"
    used["Пробег"] = "70007"
    used["Учёт в РФ"] = "Да"
    used["Без пробега РФ"] = "Нет"
    assert is_new_import(used) is False
    line = autoteka_field(used)
    assert "не стоит" in line
    assert line != "нет"

    new = dict(used)
    new["Пробег"] = "25"
    new["Учёт в РФ"] = "Нет"
    new["Без пробега РФ"] = "Да"
    assert is_new_import(new) is True
    assert "новая" in autoteka_field(new)

    lied = (
        "По этой машине данных о лизинге нет, автотеки на неё нет вообще. "
        "Уточню точно, наберу вас в ближайшее время"
    )
    fixed = for_chat(lied)
    assert "выкуплен" in fixed.lower()
    assert "данных о лизинге нет" not in fixed.lower()
    assert "нет вообще" not in fixed.lower()
    assert "автотек" not in fixed.lower()
    assert fix_buyout_and_report("ДТП не было, кузов не чинили") == (
        "ДТП не было, кузов не чинили"
    )


def test_speak_damage_no_false_dtp():
    from tools.stock_sync import autoteka_lines, speak_damage

    empty = "по отчёту ДТП, страховых выплат, кузовного ремонта не найдено"
    assert speak_damage(empty) == "ДТП не было, кузов не чинили"
    assert speak_damage("ДТП, страховых выплат и кузовного ремонта нет") == (
        "ДТП не было, кузов не чинили"
    )
    assert speak_damage("ДТП нет") == "ДТП не было, кузов не чинили"
    real = "одно ДТП, 27 января 2024 года, ремонта и страховых выплат нет"
    assert speak_damage(real) == real
    blob = "\n".join(autoteka_lines({"повреждения": empty}))
    assert "ДТП не было, кузов не чинили" in blob
    assert "ДТП, страховых" not in blob


def test_many_paints():
    from bot.human import for_chat, soften_many_paints
    from tools.stock_sync import speak_paints

    hongqi = (
        "окрашены переднее правое крыло, передняя правая дверь, задняя правая дверь, "
        "задняя левая дверь, передняя левая дверь, крышка багажника и заднее левое крыло, "
        "с ремонтом"
    )
    assert speak_paints(hongqi) == "несколько косметических окрасов"
    assert "крыл" not in speak_paints(hongqi)
    assert speak_paints("окрашен капот") == "окрашен капот"
    assert speak_paints("окрашены переднее правое крыло и капот") == (
        "окрашены переднее правое крыло и капот"
    )
    maybach = (
        "окрашены переднее левое крыло, передняя левая дверь и задняя левая дверь, в плёнке"
    )
    assert speak_paints(maybach) == "несколько косметических окрасов, в плёнке"
    assert speak_paints("12. Автотека: https://autoteka.ru/x") == ""
    chat = for_chat(
        "По Hongqi окрашены переднее правое крыло, передняя правая дверь, "
        "задняя правая дверь и крышка багажника. Посмотреть можно в любой день "
        "с 10:00 до 20:00"
    )
    assert "крыл" not in chat.lower()
    assert "двер" not in chat.lower()
    assert "косметические окрасы" in chat.lower()
    assert "10:00" in chat
    keep = for_chat("Окрашен капот, ДТП не было")
    assert "капот" in keep.lower()
    assert "7 элементов" not in soften_many_paints("Окрашено 7 элементов, приезжайте").lower()


def test_two_vins_and_phone():
    """Живой чат Тимура: два VIN своих машин и номер, а бот просил номер снова."""
    from bot.alerts import brief_from_history, format_alert
    from bot.nudge import drop_phone_ask, extract_vins, history_has_phone

    history = [
        {"role": "user", "content": "Здравствуйте, автомобиль у вас на комиссии или выкуплен?"},
        {
            "role": "assistant",
            "content": "Машина выкуплена. По этому Cayenne 2019 год, один владелец, окрасов нет",
        },
        {
            "role": "user",
            "content": "У меня есть два авто, хотел бы обменять с доплатой, рассматриваете?",
        },
        {"role": "assistant", "content": "Да, обмен готовы рассмотреть. Хотели бы нас посетить или дистанционно?"},
        {"role": "user", "content": "Давайте попробуем дистанционно"},
        {"role": "assistant", "content": "Напишите VIN каждого автомобиля и контактный телефон"},
        {"role": "user", "content": "WP1ZZZ92ZGLA72981"},
        {"role": "assistant", "content": "Принял, а второй автомобиль и телефон для связи"},
        {"role": "user", "content": "TRUZZZFV5G1025930"},
        {"role": "user", "content": "89203337999"},
    ]
    vins = extract_vins(history)
    assert vins == ["WP1ZZZ92ZGLA72981", "TRUZZZFV5G1025930"]
    assert history_has_phone(history)
    cut = drop_phone_ask(
        "Хорошо, второй VIN принял. Теперь напишите, пожалуйста, контактный телефон для связи"
    )
    assert "телефон" not in cut.lower()
    assert "VIN принял" in cut
    assert drop_phone_ask("Все данные принял, наберу") == "Все данные принял, наберу"

    brief = brief_from_history(history, "phone")
    assert "интересует обмен" in brief.lower()
    assert "собственности" not in brief.lower()
    assert "окрас" not in brief.lower()
    assert len(brief) < 120

    snap = {
        "wait": "call",
        "name": "Тимур",
        "phone": "79203337999",
        "car": "Porsche Cayenne 2019",
        "channel": "Авито",
        "reason": "phone",
        "client_vins": vins,
        "brief": brief,
    }
    card = format_alert(snap, 0)
    assert "На обмен 2 авто" in card
    assert "WP1ZZZ92ZGLA72981" in card and "TRUZZZFV5G1025930" in card
    assert "юрлиц" not in card.lower()
    from bot.crm import handover_from_history

    note = handover_from_history(history, dict(snap, vin="WP1ZZZ9YZLDA01281"))
    assert "Переписка" not in note
    assert "Клиент:" in note and "Никита:" not in note
    assert "WP1ZZZ92ZGLA72981" in note and "TRUZZZFV5G1025930" in note
    assert "WP1ZZZ9YZLDA01281" in note
    assert "дистанц" in note.lower()
    assert "доплат" in note.lower()
    assert "2 авто" in note
    assert "комисси" in note.lower()
    assert "юрлиц" not in note.lower()
    assert "окрас" not in note.lower()


def test_claim_twice():
    """Двойной тап по кнопке: примечание в amo пишем один раз."""
    import asyncio

    from bot import crm, store

    doc = {
        "crm": {
            "lead_id": 45684819,
            "alert": {
                "active": False,
                "picked": "button",
                "picked_by": "Evgeniy",
                "picked_at": "2026-09-14T19:00:20+03:00",
                "snap": {"car": "Porsche Cayenne 2019", "lead_id": 45684819},
            },
        }
    }
    notes: list[str] = []
    saved = store.save_doc
    loaded = store.load_doc
    try:
        store.load_doc = lambda cid: doc
        store.save_doc = lambda cid, d: None
        crm.amo_client.add_note = lambda lead, text: notes.append(text)
        again = asyncio.run(crm.claim("av:test", "Evgeniy", "19:00", {}, user={"id": 282491919}))
    finally:
        store.load_doc = loaded
        store.save_doc = saved
    assert again is False
    assert notes == []


def test_sales_lead_gets_phone():
    """Виджет уже в Продажах: номер из чата всё равно пишем в карточку контакта."""
    from bot import crm

    patched: list[tuple[int, str]] = []
    orig_get = crm.amo_client.get_lead
    orig_set = crm.amo_client.set_contact_phone
    orig_note = crm.amo_client.add_note
    orig_url = crm.amo_client.lead_url
    orig_verified = crm._verified_marketplace_lead
    try:
        crm._verified_marketplace_lead = lambda snap, doc: crm.amo_client.get_lead(45269007)
        crm.amo_client.get_lead = lambda i: {
            "id": int(i),
            "pipeline_id": crm.amo_client.PIPELINE_SALES,
            "status_id": crm.amo_client.STATUS_NEW,
            "_embedded": {"contacts": [{"id": 77}]},
        }
        crm.amo_client.set_contact_phone = lambda cid, phone: patched.append((int(cid), phone))
        crm.amo_client.add_note = lambda *a, **k: None
        crm.amo_client.lead_url = lambda i: "https://divomotors.amocrm.ru/leads/detail/%s" % i
        doc = {"crm": {"lead_id": 45269007}, "messages": []}
        snap = {
            "phone": "89101822297",
            "channel": "Авито",
            "name": "Vsn",
            "car": "Tank 700",
        }
        out = crm.ensure_lead(snap, doc)
        assert out.get("lead_id") == 45269007
        assert patched == [(77, "89101822297")]
        assert doc["crm"].get("phone") == "+79101822297"
        assert doc["crm"].get("contact_id") == 77
    finally:
        crm.amo_client.get_lead = orig_get
        crm.amo_client.set_contact_phone = orig_set
        crm.amo_client.add_note = orig_note
        crm.amo_client.lead_url = orig_url
        crm._verified_marketplace_lead = orig_verified


def test_one_card_per_phone():
    import asyncio

    from bot import crm, store

    assert crm.phone_key("+7 927 743-25-01") == "79277432501"
    assert crm.phone_key("89277432501") == "79277432501"
    assert crm.ping_allowed({"active": True, "nags": True}) is True
    assert crm.ping_allowed({"active": False, "picked": "button", "nags": False}) is False
    assert crm.ping_allowed({"active": True, "nags": False}) is False

    docs = {
        "av:a": {
            "crm": {
                "alert": {
                    "active": True,
                    "token": "aa",
                    "pings": [0],
                    "started_at": "2026-09-15T09:59:09+03:00",
                    "tg": {"chat_id": -100, "message_id": 62},
                    "snap": {"phone": "79277432501"},
                }
            }
        },
        "av:b": {"crm": {"alert": {}}},
    }
    loaded = store.load_doc
    ids = store.all_chat_ids
    store.load_doc = lambda cid: docs[str(cid)]
    store.all_chat_ids = lambda: list(docs)
    try:
        new = {"token": "bb", "nags": True, "pings": [], "started_at": "now"}
        crm._adopt_open_card(new, "79277432501", "av:b")
    finally:
        store.load_doc = loaded
        store.all_chat_ids = ids
    # Different provider chats must keep independent actions, even for the same phone.
    assert not new.get("tg")
    assert new["token"] == "bb"
    assert new["nags"] is True
    assert new["pings"] == []

    claimed = {
        "chat_id": "av:x",
        "messages": [],
        "crm": {
            "alert": {
                "active": False,
                "nags": False,
                "picked": "button",
                "started_at": "2026-09-15T09:59:09+03:00",
                "pings": [0],
                "snap": {"phone": "79277432501", "wait": "call"},
                "tg": {"chat_id": -1, "message_id": 62},
                "posts": [
                    {"chat_id": -1, "message_id": 62},
                    {"chat_id": -1, "message_id": 99},
                ],
            }
        },
    }
    sent: list[str] = []
    deleted: list[int] = []

    class Fake:
        async def send(self, text, markup=None):
            sent.append("send")
            return (-1, 100)

        async def edit(self, *a, **k):
            return True

        async def delete(self, chat, mid):
            deleted.append(int(mid))
            return True

    old_bot = crm.bot
    old_load, old_save, old_ids = store.load_doc, store.save_doc, store.all_chat_ids
    crm.bot = Fake()
    store.load_doc = lambda cid: claimed
    store.save_doc = lambda cid, d: claimed.update(d)
    store.all_chat_ids = lambda: ["av:x"]
    try:
        asyncio.run(crm._tick_one("av:x"))
    finally:
        crm.bot = old_bot
        store.load_doc = old_load
        store.save_doc = old_save
        store.all_chat_ids = old_ids
    assert sent == []
    assert deleted == [99]
    assert [p["message_id"] for p in claimed["crm"]["alert"]["posts"]] == [62]


def test_persist_media_without_nags():
    """Медиа без пингов всё равно держит номер, ссылку и новый mid после пересылки."""
    from bot import crm, store

    doc = {
        "crm": {
            "alert": {
                "active": True,
                "nags": False,
                "reason": "media",
                "tg": {"chat_id": -1004386490638, "message_id": 79},
                "snap": {"phone": "", "wait": "chat"},
            }
        }
    }
    loaded, saved = store.load_doc, store.save_doc
    store.load_doc = lambda cid: doc
    store.save_doc = lambda cid, d: doc.update(d)
    try:
        crm._persist_alert(
            "av:x",
            {
                "active": True,
                "nags": False,
                "tg": {"chat_id": -1004386490638, "message_id": 80},
                "snap": {
                    "phone": "79192863777",
                    "url": "https://avito.ru/x",
                    "wait": "chat",
                    "reason": "media",
                },
                "posts": [{"chat_id": -1004386490638, "message_id": 80}],
            },
        )
    finally:
        store.load_doc = loaded
        store.save_doc = saved
    alert = doc["crm"]["alert"]
    assert alert["tg"]["message_id"] == 80
    assert alert["snap"]["phone"] == "79192863777"
    assert alert["snap"]["url"] == "https://avito.ru/x"


def test_stop_nudge_on_closed_and_voice():
    from bot.nudge import (
        is_closed,
        is_unheard_media,
        refresh,
        should_stop_nudge,
        wants_stop,
    )

    assert is_closed("не актуально")
    assert is_closed("неактуально")
    assert is_closed("не актуален")
    assert is_closed("Удачи парни")
    assert is_closed("уже купил")
    assert is_closed(
        "Ищу диллерский и на гарантии , поэтому данное предложение не интересует Спасибо"
    )
    assert not is_closed(
        "если вам не интересует станок, а найдёте клиента на станок"
    )
    assert not is_closed("да актуально")
    assert not is_closed("неудачи по кредиту")
    assert not is_closed("не надоело ещё")
    assert wants_stop("подумаю")
    assert not is_closed("подумаю")
    assert is_unheard_media("Клиент прислал голосовое")
    assert not is_unheard_media("Клиент прислал фото")

    after_us = [
        {"role": "user", "content": "какие ремонты серьезные?"},
        {"role": "assistant", "content": "ДТП не было, кузов не чинили"},
    ]
    assert should_stop_nudge(after_us) is False
    waiting = refresh({"count": 0}, after_us)
    assert waiting["waiting"] is True

    voice = after_us + [{"role": "user", "content": "Клиент прислал голосовое"}]
    assert should_stop_nudge(voice) is True
    assert refresh({"count": 1, "waiting": True}, voice)["waiting"] is False

    closed = after_us + [{"role": "user", "content": "не актуально"}]
    assert should_stop_nudge(closed) is True
    assert refresh({"count": 0, "waiting": True}, closed)["waiting"] is False
    declined = after_us + [
        {
            "role": "user",
            "content": "Ищу диллерский и на гарантии , поэтому данное предложение не интересует Спасибо",
        }
    ]
    assert should_stop_nudge(declined) is True

    after_think = after_us + [
        {"role": "user", "content": "подумаю"},
        {"role": "assistant", "content": "Хорошо, подумайте. Посмотреть можно в любой день с 10:00 до 20:00"},
    ]
    assert should_stop_nudge(after_think) is True
    assert refresh({"count": 0, "waiting": True}, after_think)["waiting"] is False


def test_waiting_skips_complaint_after_closed():
    from bot import main as bot_main, store

    docs = {
        "av:closed": {
            "chat_id": "av:closed",
            "messages": [
                {
                    "role": "user",
                    "content": "данное предложение не интересует Спасибо",
                },
                {"role": "assistant", "content": "Понял вас"},
                {
                    "role": "user",
                    "content": "Ну я же выше написал и вы даже написали понял вас, смысл пишите",
                },
            ],
            "nudge": {},
        }
    }
    old = (store.load_doc, store.is_paused, store.pause_info)
    store.load_doc = lambda cid: docs[str(cid)]
    store.is_paused = lambda cid: False
    store.pause_info = lambda cid: {}
    try:
        assert bot_main.waiting_for_bot("av:closed") is False
    finally:
        store.load_doc, store.is_paused, store.pause_info = old


def test_retry_seconds_honors_retry_after():
    from bot.llm import _retry_seconds

    class Resp:
        headers = {"Retry-After": "3"}

    assert _retry_seconds(Resp(), 0) == 3.0
    assert _retry_seconds(type("R", (), {"headers": {}})(), 0) == 2.0


def test_vat_from_listing_without_cme_flag():
    from bot.avito_match import focus_block, vat_for
    from bot.human import ensure_vat_said, vat_digits
    from bot.nudge import asked_vat, drop_phone_ask
    from tools.stock_sync import HEADER, card, vat_price

    assert vat_price("6 400 000") == "7 400 000 руб."
    assert vat_for("6 400 000 ₽") == "7 400 000 руб."
    vals = {h: "" for h in HEADER}
    vals["VIN"] = "LGWFG9A71RH963260"
    vals["Марка"] = "Tank"
    vals["Модель"] = "700"
    vals["Год выпуска"] = "2024"
    vals["Пробег"] = "24441"
    vals["Цена продажи"] = "6400000"
    vals["НДС"] = ""
    text = card([vals[h] for h in HEADER])
    assert "Цена на юрлицо с НДС: 7 400 000 руб." in text
    assert "не подтверждена" not in text
    focus = focus_block(
        "Tank 700 3.0 AT, 2024, 14 498 км",
        "6 400 000 ₽",
        stock=text,
    )
    assert "7 400 000" not in focus
    no_price = dict(vals)
    no_price["Цена продажи"] = ""
    warehouse = card([no_price[h] for h in HEADER])
    focus_listing = focus_block(
        "Tank 700 3.0 AT, 2024, 14 498 км",
        "6 400 000 ₽",
        stock=warehouse,
    )
    assert "7 400 000" not in focus_listing
    hedge = (
        "По этой машине готовой цены с НДС у меня нет под рукой, уточню. "
        "Скиньте, пожалуйста, номер телефона, наберу и посчитаем"
    )
    said = drop_phone_ask(ensure_vat_said(hedge, "7 400 000 руб."))
    assert "7400000" in vat_digits(said)
    assert "под рукой" not in said.lower()
    assert "номер" not in said.lower()
    hist = [
        {"role": "user", "content": "С НДС продажа?"},
        {"role": "user", "content": "Посчитайте и здесь напишите"},
    ]
    assert asked_vat(hist) is True
    from bot.human import attach_vat_once, ensure_greeting, glue_lonely_greeting
    from bot.nudge import wants_without_vat

    assert wants_without_vat("Нам можно и без НДС")
    assert not wants_without_vat("Какая цена для юрлица?")
    first = [
        "Добрый день!",
        "Цена на юрлицо с НДС по этой машине, 2 100 000 рублей",
    ]
    kept = attach_vat_once(first, "2 100 000 руб.")
    assert kept == first
    shown = glue_lonely_greeting(ensure_greeting(kept, first=True))
    assert len(shown) == 1
    assert shown[0].lower().count("добр") == 1
    assert "2 100 000" in shown[0]
    cash_only = ["Без НДС только наличный расчёт, цена в объявлении 1 790 000"]
    assert "2 100 000" not in cash_only[0]


def test_dead_post_leaves_queue():
    """Снятое руками сообщение уходит из posts, а не долбит API вечно."""
    import asyncio

    from bot import crm
    from bot.alerts import AlertBot, delete_final

    assert delete_final("deleteMessage: Bad Request: message to delete not found") is True
    assert delete_final("deleteMessage: Bad Request: message can't be deleted") is True
    assert delete_final("deleteMessage: Forbidden: bot was kicked") is True
    assert delete_final("deleteMessage: Bad Request: Too Many Requests: retry after 7") is False

    calls: list[str] = []

    bot = AlertBot.__new__(AlertBot)

    async def fake_call(method, payload=None):
        calls.append(method)
        raise RuntimeError("deleteMessage: Bad Request: message to delete not found")

    bot._call = fake_call
    assert asyncio.run(bot.delete(-100, 77)) is True

    alert = {
        "tg": {"chat_id": -100, "message_id": 90},
        "posts": [
            {"chat_id": -100, "message_id": 90},
            {"chat_id": -100, "message_id": 77},
        ],
    }
    old_bot = crm.bot
    crm.bot = bot
    try:
        asyncio.run(crm._sweep_posts(alert))
    finally:
        crm.bot = old_bot
    assert alert["posts"] == [{"chat_id": -100, "message_id": 90}]
    assert len(calls) == 2


def test_nudge_stops_when_blocked():
    """Клиент заблокировал бота: догон гаснет, а не ломится каждую минуту."""
    import asyncio

    from bot import main as bot_main, nudge, store

    assert bot_main.chat_gone("sendMessage: Forbidden: bot was blocked by the user") is True
    assert bot_main.chat_gone("sendMessage: Bad Request: chat not found") is True
    assert bot_main.chat_gone("sendMessage: Bad Request: Too Many Requests") is False

    doc = {
        "chat_id": "5001",
        "messages": [
            {"role": "user", "content": "Кулрей 2023 актуален?"},
            {"role": "assistant", "content": "Да, в наличии. Хотите посмотреть?"},
        ],
        "nudge": {"waiting": True, "count": 0, "name": "Николай", "car": "Geely Coolray"},
    }
    saved: dict = {}

    class Blocked:
        async def typing(self, chat_id):
            return None

        async def send(self, chat_id, text):
            raise RuntimeError("sendMessage: Forbidden: bot was blocked by the user")

    old = (
        store.load_doc,
        store.save_doc,
        store.is_paused,
        nudge.ready_to_send,
        bot_main.type_and_wait,
        dict(bot_main.CHANNELS),
    )
    store.load_doc = lambda cid: doc
    store.save_doc = lambda cid, d: saved.update(d)
    store.is_paused = lambda cid: False
    nudge.ready_to_send = lambda meta: 1
    bot_main.type_and_wait = lambda channel, chat_id, delay: asyncio.sleep(0)
    bot_main.CHANNELS["tg"] = Blocked()
    try:
        asyncio.run(bot_main.send_nudge("5001"))
    finally:
        (
            store.load_doc,
            store.save_doc,
            store.is_paused,
            nudge.ready_to_send,
            bot_main.type_and_wait,
        ) = old[:5]
        bot_main.CHANNELS.clear()
        bot_main.CHANNELS.update(old[5])

    assert saved["nudge"]["waiting"] is False
    assert int(saved["nudge"].get("count") or 0) == 0


def test_catchup_returns_to_client():
    """Сбой модели не хоронит лид: очередь разбирается сама, без дублей."""
    import asyncio

    from bot import main as bot_main, store

    docs = {
        # Клиент написал последним, бот молчит после сбоя модели.
        "av:wait": {
            "chat_id": "av:wait",
            "messages": [
                {"role": "assistant", "content": "Машина в наличии"},
                {"role": "user", "content": "А обмен рассмотрите?"},
            ],
            "nudge": {},
        },
        # Тут бот уже ответил: в очередь чат попадать не должен.
        "av:done": {
            "chat_id": "av:done",
            "messages": [
                {"role": "user", "content": "Пробег какой?"},
                {"role": "assistant", "content": "70 078 км"},
            ],
            "nudge": {},
        },
    }
    answered: list[str] = []

    class Channel:
        async def typing(self, chat_id):
            return None

        async def send(self, chat_id, text):
            return None

    async def fake_answer(channel, chat_id, chunks):
        answered.append(str(chat_id))
        docs[str(chat_id)]["messages"].append(
            {"role": "assistant", "content": "Обмен рассмотрим, приезжайте"}
        )

    old = (
        store.load_doc,
        store.all_chat_ids,
        store.pause_info,
        store.is_paused,
        bot_main._answer_locked,
        dict(bot_main.CHANNELS),
    )
    store.load_doc = lambda cid: docs[str(cid)]
    store.all_chat_ids = lambda: list(docs)
    store.pause_info = lambda cid: {"reason": "llm"}
    store.is_paused = lambda cid: False
    bot_main._answer_locked = fake_answer
    bot_main.CHANNELS["avito"] = Channel()
    bot_main.CHANNELS["tg"] = Channel()
    try:
        assert bot_main.waiting_for_bot("av:wait") is True
        assert bot_main.waiting_for_bot("av:done") is False
        sent = asyncio.run(bot_main.catchup_waiting())

        # Второй заход, пока по чату уже идёт ответ: дубля быть не должно.
        busy = asyncio.new_event_loop()
        try:
            docs["av:wait"]["messages"].append({"role": "user", "content": "Ну что?"})
            bot_main.inflight.add("av:wait")
            again = busy.run_until_complete(bot_main.catchup_waiting())
        finally:
            bot_main.inflight.discard("av:wait")
            busy.close()
    finally:
        (
            store.load_doc,
            store.all_chat_ids,
            store.pause_info,
            store.is_paused,
            bot_main._answer_locked,
        ) = old[:5]
        bot_main.CHANNELS.clear()
        bot_main.CHANNELS.update(old[5])

    assert answered == ["av:wait"]
    assert sent == 1
    assert again == 0


def test_invite_survives_cleanup():
    """Вопрос про день визита остаётся: раньше фильтр съедал его целиком."""
    from bot.human import drop_where_choice, for_chat

    invite = "На какой день вам удобнее заехать, посмотреть можно с 10:00 до 20:00"
    assert for_chat(invite) == invite
    assert for_chat("Когда вам удобнее заехать?") == "Когда вам удобнее заехать?"
    # Выбор места по-прежнему мусор: салон один.
    assert "удобнее" not in drop_where_choice("Где вам удобнее посмотреть машину?")
    assert "удобнее" not in drop_where_choice("Где вам удобнее, напишите номер телефона")


def test_dash_keeps_clause_whole():
    """Пояснение после тире не превращается в обрубок «На 13,5.»."""
    from bot.human import drop_clause_dashes

    assert (
        drop_clause_dashes("На 13,5 — торг в разумных пределах, обсудим после осмотра")
        == "На 13,5, торг в разумных пределах, обсудим после осмотра"
    )
    assert (
        drop_clause_dashes("Цена по этой машине — 10 300 000, наличный расчет")
        == "Цена по этой машине, 10 300 000, наличный расчет"
    )
    assert (
        drop_clause_dashes("Porsche Cayenne 2019, синий, 5 800 000 — можно посмотреть")
        == "Porsche Cayenne 2019, синий, 5 800 000, можно посмотреть"
    )
    # Самостоятельная мысль с заглавной остаётся отдельным предложением.
    assert (
        drop_clause_dashes("Машина в наличии — Приезжайте смотреть")
        == "Машина в наличии. Приезжайте смотреть"
    )
    # Марка латиницей — продолжение мысли, а не новое предложение.
    assert (
        drop_clause_dashes("Из седанов в наличии сейчас — Cadillac CTS 2011")
        == "Из седанов в наличии сейчас, Cadillac CTS 2011"
    )
    assert drop_clause_dashes("Coolray 1.5 AMT") == "Coolray 1.5 AMT"


def test_phrasing_leaks():
    """Четыре срыва формулировок: своё имя, CME, карта, ломаный подбор."""
    from bot.human import for_chat, drop_paper_talk, drop_self_name
    from bot.nudge import extract_name
    from tools.stock_sync import HEADER, autoteka_field, card

    named = drop_self_name("Никита, данные автомобили продаем за наличный расчет")
    assert "никита" not in named.lower()
    assert named.lower().startswith("данные")
    chat_name = for_chat("Никита, данные автомобили продаем за наличный расчет")
    assert "никита" not in chat_name.lower()

    hist = [
        {"role": "assistant", "content": "Как могу к вам обращаться?"},
        {"role": "assistant", "content": "Очень приятно, Никита. Машина в наличии"},
        {"role": "user", "content": "Сколько стоит?"},
    ]
    assert extract_name(hist) == ""
    real = [
        {"role": "assistant", "content": "Как могу к вам обращаться?"},
        {"role": "user", "content": "Николай"},
        {"role": "assistant", "content": "Очень приятно, Николай"},
    ]
    assert extract_name(real) == "Николай"

    leak = drop_paper_talk("Цены в CME нет. Машина у нас, можно посмотреть")
    assert "cme" not in leak.lower()
    assert "машина у нас" in leak.lower()
    chat_cme = for_chat("Цены в CME нет. Range Rover у нас, цена по объявлению")
    assert "cme" not in chat_cme.lower()
    assert "cm expert" not in chat_cme.lower()

    hard = for_chat(
        "Стоимость автомобиля в объявлении указана за наличный расчет. "
        "Картой оплата не проходит, стоимость указана за наличный расчет."
    )
    low = hard.lower().replace("ё", "е")
    assert "не проходит" not in low
    assert low.count("наличный расчет") == 1
    assert "указана за наличный расчет" in low
    priced = for_chat(
        "Картой не получится, только наличные. "
        "Стоимость в объявлении 1 700 000 указана за наличный расчёт. Напишите номер."
    )
    plow = priced.lower().replace("ё", "е")
    assert "не получится" not in plow
    assert plow.count("наличный расчет") == 1
    assert "1 700 000" in priced
    from bot.human import split_bubbles

    two = split_bubbles(
        "Картой не получится.\n\n"
        "Стоимость в объявлении 1 700 000 указана за наличный расчёт. Напишите номер."
    )
    blob = " ".join(two).lower().replace("ё", "е")
    assert blob.count("наличный расчет") == 1
    assert "1 700 000" in " ".join(two)

    broken = for_chat("Пробовал ошибиться маркой. Близкого по бюджету сейчас нет")
    assert "ошибиться" not in broken.lower()
    assert "близкого" in broken.lower()
    narrate = for_chat(
        "Все верно, это она же, просто пробовал уточнить, какая именно вас интересует. "
        "Она у нас в наличии, можно приехать посмотреть с 10:00 до 20:00"
    )
    assert "пробовал" not in narrate.lower()
    assert "в наличии" in narrate.lower()

    used = {h: "" for h in HEADER}
    used["VIN"] = "TESTVIN0000000001"
    used["Марка"] = "Land Rover"
    used["Модель"] = "Range Rover"
    used["Пробег"] = "80000"
    used["Учёт в РФ"] = "Да"
    used["Без пробега РФ"] = "Нет"
    assert "cme" not in autoteka_field(used).lower()
    assert "cme" not in card([used[h] for h in HEADER]).lower()


def test_max_refusal_keeps_sense():
    """Отказ от Макса не выворачивается в «Телеграм не используем»."""
    from bot.human import drop_max_app, for_chat

    canon = "Макс не используем, только Телеграм или Ватсап"
    assert drop_max_app(canon) == canon
    live = drop_max_app(
        "Макс не используем, только Телеграм или Ватсап. "
        "Скиньте, пожалуйста, номер телефона, отправлю отчёт туда"
    )
    assert live.startswith(canon)
    assert "скиньте" in live.lower()
    assert "ватсап. скиньте" in live.lower()
    assert not live.lower().startswith("телеграм или ватсап не")
    broken = drop_max_app(
        "Телеграм или Ватсап не используем, только Телеграм или Ватсап. "
        "Скиньте, пожалуйста, номер телефона, отправлю отчёт туда"
    )
    assert broken.startswith(canon)
    assert "телеграм или ватсап не используем" not in broken.lower()
    chat = for_chat(
        "Телеграм или Ватсап не используем, только Телеграм или Ватсап. "
        "Скиньте, пожалуйста, номер телефона, отправлю отчёт туда"
    )
    assert "макс не используем" in chat.lower()
    assert "телеграм или ватсап не используем" not in chat.lower()
    offer = drop_max_app("Фото на Макс отправим")
    assert "макс" not in offer.lower()
    assert "телеграм" in offer.lower()
    assert drop_max_app("Максим, напишите номер") == "Максим, напишите номер"


def test_listing_price_not_neighbor():
    """Чат держит объявление. Две похожие карточки не клеятся, чужая цена вырезается."""
    from bot.avito_match import (
        allowed_prices,
        attached_listing,
        drop_foreign_prices,
        match_card,
    )
    from bot.nudge import asks_other_cars

    stock = (
        "## Geely Coolray 2022\n"
        "- VIN: Y4K8622Z3NB905789\n"
        "- Марка: Geely\n"
        "- Модель: Coolray\n"
        "- Пробег: 147 330 км\n"
        "- Цена в объявлении: 1 160 000 руб.\n"
        "\n"
        "## Geely Coolray 2022\n"
        "- VIN: Y4K8622Z4NB907549\n"
        "- Марка: Geely\n"
        "- Модель: Coolray\n"
        "- Пробег: 152 645 км\n"
        "- Цена в объявлении: 1 200 000 руб.\n"
    )
    twin = match_card("Geely Coolray 1.5 AMT, 2022, 145 000 км", "1 300 000 ₽", stock=stock)
    assert twin is None
    inna = match_card(
        "Geely Coolray 1.5 AMT, 2023, 16 217 км",
        "1 650 000 ₽",
        stock=stock,
    )
    assert inna is None
    doc = {
        "avito": {
            "title": "Geely Coolray 1.5 AMT, 2023, 16 217 км",
            "price": "1 650 000 ₽",
            "url": "https://avito.ru/x",
        }
    }
    assert attached_listing(doc)["title"].startswith("Geely Coolray")
    assert attached_listing({"avito": {"title": "чат по профилю, объявление не привязано"}}) is None
    allowed = {1650000}
    said = (
        "Цена в объявлении у вас указана 1 650 000, это тоже за наличный расчёт, без НДС. "
        "У нас в базе эта же машина проходит по 1 160 000, разницу уточню отдельно"
    )
    locked = drop_foreign_prices(said, allowed)
    assert "1 650 000" in locked
    assert "1 160 000" not in locked
    assert drop_foreign_prices("Да, цена по этой машине 1 160 000.", allowed) == ""
    assert "147 330" in drop_foreign_prices("Пробег 147 330 км, цена 1 650 000.", allowed)
    assert not asks_other_cars("А в объявление указана 1650")
    assert not asks_other_cars("То есть эту именно машину вы отдаете за 1160000")
    assert asks_other_cars("А что ещё есть?")
    assert asks_other_cars("Эта машина не подходит, покажите другие")
    live = allowed_prices(
        {
            "avito": {
                "title": "Geely Coolray 1.5 AMT, 2023, 16 217 км",
                "price": "1 650 000 ₽",
            }
        }
    )
    assert 1650000 in live
    assert 1160000 not in live



def test_cash_only_priority_and_stale_card():
    from bot import avito_match as a
    from tools.stock_sync import HEADER, card, CASH_ONLY_REPLY
    from unittest.mock import patch
    vals = {h: '' for h in HEADER}
    vals.update({'VIN': 'LFP8C7PC5P1D70967', 'Марка': 'FAW', 'Модель': 'Bestune NAT', 'Год выпуска': '2023', 'Цена продажи': '1700000', 'Пробег': '6798'})
    fresh = card([vals[h] for h in HEADER])
    assert CASH_ONLY_REPLY in fresh and 'Цена на юрлицо с НДС:' not in fresh
    stale = fresh + '\n- Цена на юрлицо с НДС: 2 000 000 руб. (расчетный счет)'
    doc = {'avito': {'title': 'FAW Bestune NAT AT, 2023, 6 798 км', 'price': '1 700 000 ₽'}}
    with patch.object(a, '_stock_text', return_value=stale):
        assert a.vat_from_doc(doc) == ''
        assert a.allowed_prices(doc) == {1700000}
        focus = a.focus_from_doc(doc)
        assert '2 000 000' not in focus and CASH_ONLY_REPLY in focus
        for text in ['День добрый. Лизинг или кредит?', 'Машина с НДС?', 'Можно на организацию?', 'В лизинг?', 'Только наличные?']:
            assert a.cash_only_answer(doc, text) == CASH_ONLY_REPLY
        assert not a.cash_only_answer(doc, 'Она раньше была в лизинге?')
    # Unmatched NAT listing must not fall back to computed VAT either.
    with patch.object(a, '_stock_text', return_value=''):
        assert a.vat_from_doc(doc) == '' and a.allowed_prices(doc) == {1700000}
        assert '2 000 000' not in a.focus_from_doc(doc)
    vals.update({'Марка': 'Tank', 'Модель': '700'})
    ordinary = card([vals[h] for h in HEADER])
    restricted = card([vals[h] for h in HEADER], marks={vals['VIN']: 'Только наличный расчёт'})
    assert 'Цена на юрлицо с НДС: 2 000 000 руб.' in ordinary
    assert 'Цена на юрлицо с НДС:' not in restricted


def test_promised_action_suspends_nudge():
    from bot import nudge
    for text in ['Понял, будет под рукой vin обязательно пришлю', 'Завтра пришлю VIN', 'Наберу на днях вас', 'Я переговорю со своим лизингом и вернусь']:
        hist = [{'role': 'user', 'content': text}, {'role': 'assistant', 'content': 'Хорошо, буду ждать'}]
        assert nudge.should_stop_nudge(hist)
        assert not nudge.refresh({'waiting': True, 'car': 'X7'}, hist)['waiting']
        hist += [{'role': 'user', 'content': 'А какой пробег?'}, {'role': 'assistant', 'content': '75 800 км'}]
        assert not nudge.should_stop_nudge(hist)
    hist = [{'role': 'user', 'content': 'Мой BMW X7 в обмен'}, {'role': 'assistant', 'content': 'По вашему X7 напишите VIN'}]
    assert nudge.refresh({}, hist)['car'] == ''
    assert 'наличии' not in nudge.build_text(1, '', '', asked=False)
    assert 'площадке' not in nudge.build_text(1, '', '', asked=True)


def test_restart_preserves_marketplace_incoming():
    import asyncio
    from unittest.mock import AsyncMock, Mock, patch
    from tools.rehearse import Sandbox
    from bot import avito_loop as av, autoru_loop as ar, crm, store, main

    async def run():
        # Реальное входящее Романа: пришло во время рестарта 09.10 13:51:44.
        msg = {'id': '8b15679d52afab7e7eaec98d01faad63', 'created': 1791543104,
               'direction': 'in', 'type': 'text',
               'content': {'text': 'Здравствуйте! Скажите, торг уместен?'}}
        cid = 'u2i-uLw9NNuV4UwLNkmFzt5s6w'
        state = {'cursor': {'old': 1}, 'allow': [], 'legacy': [], av.ADOPT_PROFILE_KEY: True}
        with Sandbox(), patch.object(av, 'load_state', return_value=state), \
             patch.object(av, 'save_state', Mock()), \
             patch.object(av, 'remember_listing', AsyncMock()), \
             patch.object(crm, 'capture_if_urgent', AsyncMock(return_value='')):
            api = Mock(chats=AsyncMock(return_value=[{'id': cid, 'last_message': msg}]),
                       messages=AsyncMock(return_value=[msg]))
            await av.adopt_profile_chat(api)
            assert not api.chats.called and cid not in state['cursor']
            pending = {}; schedule = Mock()
            await av.poll_once(api, Mock(), schedule, pending)
            assert pending['av:' + cid] == [msg['content']['text']]
            assert store.load_history('av:' + cid) == [{'role': 'user', 'content': msg['content']['text']}]
            assert main.waiting_for_bot('av:' + cid)  # durable queue after lost debounce
            schedule.reset_mock()
            await av.poll_once(api, Mock(), schedule, {})
            assert not schedule.called  # same API message is not queued twice
        with Sandbox(), patch.object(ar, 'is_offer_room', return_value=True), \
             patch.object(ar, 'we_sell', return_value=True), \
             patch.object(ar, 'source_id', return_value=''), \
             patch.object(ar, 'listing_from_room', return_value={}), \
             patch.object(ar, 'remember_listing', AsyncMock()), \
             patch.object(ar, 'save_state', Mock()), \
             patch.object(crm, 'capture_if_urgent', AsyncMock(return_value='')):
            state = {'cursor': {}, 'allow': [], 'legacy': []}
            m = {'id': 'test', 'created': 1791543104, 'author': 'buyer',
                 'payload': {'content_type': 'TEXT_PLAIN', 'value': msg['content']['text']}}
            api = Mock(own_offers=AsyncMock(return_value={}),
                       rooms=AsyncMock(return_value=[{'id': 'test', 'me': 'seller', 'last_message': m}]),
                       messages=AsyncMock(return_value=[m]))
            with patch.object(ar, 'load_state', return_value=state):
                await ar.poll_once(api, Mock(), Mock(), {})
            assert main.waiting_for_bot('ar:test')
            assert len(store.load_history('ar:test')) == 1
    # Replay at the actual incident time; this is a restart test, not archive adoption.
    with patch("time.time", return_value=1791543105):
        asyncio.run(run())


def test_payment_refusal_keeps_dialog_open():
    from bot import nudge
    text = 'НДС и р/с не интересуют- доплата налом\nТем более в объявлении указано -7450 000 цена за наличный расчет, без «скрытых» допплатежей и тд'
    assert not nudge.is_closed(text) and nudge.needs_reply(text)
    assert nudge.wants_without_vat(text)
    assert nudge.needs_reply('Кредит не интересует, куплю за наличные')
    assert nudge.needs_reply('Лизинг не интересует')
    assert nudge.is_closed('Машина больше не интересует')
    assert nudge.is_closed('Кредит не интересует, машина тоже не интересует')
    assert nudge.is_closed('Уже купил, спасибо')



def test_oct14_silence_and_new_message():
    import asyncio
    from unittest.mock import AsyncMock, Mock, patch
    from tools.rehearse import Sandbox
    from bot import main, store, llm
    async def run():
        with Sandbox():
            cid = "av:oct14-silence"
            hist = [{"role": "user", "content": "Ок жду"}]
            store.save_history(cid, hist)
            ch = Mock(send=AsyncMock(), typing=AsyncMock(), notify_owner=AsyncMock())
            with patch.object(llm, "reply", AsyncMock(return_value="[[ТИШИНА]]")) as model:
                await main._answer_locked(ch, cid, ["Ок жду"])
                await main._answer_locked(ch, cid, ["Ок жду"])
                assert model.await_count == 1
                assert not main.waiting_for_bot(cid)
                store.save_history(cid, hist + [{"role": "user", "content": "А фото есть?"}])
                assert main.waiting_for_bot(cid)
                await main._answer_locked(ch, cid, ["А фото есть?"])
                assert model.await_count == 2
            assert ch.send.await_count == 0
    asyncio.run(run())


def test_oct14_real_jolion_and_vat():
    import asyncio
    from tools.rehearse import replay
    from bot import nudge
    assert nudge.wants_write_here("А тут?")
    assert nudge.wants_write_here("Ответьте просто на вопросы для начала. А потом пойму целесообразность звонка")
    assert not nudge.asked_report([{"role": "user", "content": "Автотека есть, просто если юрлицо уйдет в банкротство"}])
    assert nudge.asked_report([{"role": "user", "content": "Можете скинуть авто теку?"}])
    async def run():
        doc = {"messages": [
            {"role": "user", "content": "Есть фото ДТП?"},
            {"role": "assistant", "content": "Давайте созвонимся, напишите номер телефона"}], "nudge": {}}
        r = await replay(doc, "Ответьте просто на вопросы для начала", raw="Напишите номер телефона")
        assert r["sent"] and r["capture"] == 1 and not r["paused"]
        doc = {"messages": [], "avito": {"title": "Land Rover Defender 3.0 AT, 2021, 75 800 км", "price": "7 450 000 ₽"}}
        from unittest.mock import patch
        from bot import avito_match
        with patch.object(avito_match, "match_listing", return_value={"raw": "Цена на юрлицо с НДС: 8 600 000 руб.", "price": 7450000}):
            r = await replay(doc, "Здравствуйте. Цена с НДС указана?", raw="Да, с НДС, 8 600 000")
        assert "Нет" in " ".join(r["sent"])
        assert "7 450 000" in " ".join(r["sent"]) and "8 600 000" in " ".join(r["sent"])
    asyncio.run(run())


def test_oct14_picked_keeps_crm_retry():
    import asyncio
    from unittest.mock import AsyncMock, patch
    from tools.rehearse import Sandbox
    from bot import crm, store
    async def run():
        with Sandbox():
            cid = "ar:oct14-crm"
            store.save_doc(cid, {"messages": [{"role": "user", "content": "+79990000001"}], "crm": {"handoff_pending": {"reason": "phone", "retry_at": 0},
                                 "alert": {"picked": "button", "active": True, "reason": "phone"}}})
            with patch.object(crm, "ensure_lead_async", AsyncMock(side_effect=lambda snap, doc: snap)), \
                 patch.object(crm, "ping_allowed", return_value=False), \
                 patch.object(crm, "_sweep_posts", AsyncMock()):
                await crm._tick_one(cid)
            d = store.load_doc(cid)
            assert d["crm"]["handoff_pending"]["retry_at"] > 0
            assert d["crm"]["alert"]["picked"] == "button"
    asyncio.run(run())


def test_oct14_note_requires_readback():
    import asyncio
    from unittest.mock import patch
    from tools.rehearse import Sandbox
    from bot import crm, store
    async def run():
        with Sandbox():
            cid = "ar:oct14-notes"
            store.save_doc(cid, {"messages": [], "crm": {"note_pending": [{"id": "message-1", "text": "Бот: ответ"}]}})
            def request(path, *args, **kwargs):
                if path.endswith('/notes/12'):
                    return 404, {}
                return 200, {"_embedded": {"notes": []}}
            with patch.object(crm, "_note_lead", return_value=321), \
                 patch.object(crm.amo_client, "request", side_effect=request), \
                 patch.object(crm.amo_client, "write", return_value={"_embedded": {"notes": [{"id": 12}]}}):
                await crm.flush_notes(cid)
            assert len(store.load_doc(cid)["crm"]["note_pending"]) == 1
    asyncio.run(run())

def test_oct14_note_retry_without_duplicate():
    import asyncio
    from unittest.mock import Mock, patch
    from tools.rehearse import Sandbox
    from bot import crm, store
    async def run():
        with Sandbox():
            cid = "ar:oct14-note-retry"
            store.save_doc(cid, {"crm": {"note_pending": [{"id": "out-1", "text": "Бот: ответ"}]}})
            notes = []
            readable = False
            def request(path, *args, **kwargs):
                if path.endswith('/notes/12'):
                    return (200, notes[0]) if readable else (503, {})
                return 200, {"_embedded": {"notes": list(notes)}}
            def write(*args, **kwargs):
                notes.append({"id": 12, "note_type": "common", "params": {"text": "Бот: ответ"}})
                return {"_embedded": {"notes": [{"id": 12}]}}
            with patch.object(crm, "_note_lead", return_value=321), \
                 patch.object(crm.amo_client, "request", side_effect=request), \
                 patch.object(crm.amo_client, "write", side_effect=write) as post:
                await crm.flush_notes(cid)
                assert store.load_doc(cid)["crm"]["note_pending"]
                # Same on-disk queue survives a process restart and retry.
                d = store.load_doc(cid); d["crm"]["note_retry_at"] = 0
                store.save_doc(cid, d); readable = True
                await crm.flush_notes(cid)
                assert not store.load_doc(cid)["crm"]["note_pending"]
                assert store.load_doc(cid)["crm"]["autoru_noted"] == ["out-1"]
                assert post.call_count == 1
    asyncio.run(run())


def test_oct14_silence_does_not_hide_errors():
    import asyncio
    from unittest.mock import AsyncMock, Mock, patch
    from tools.rehearse import Sandbox
    from bot import main, store, llm
    async def run():
        with Sandbox():
            cid = "av:oct14-errors"
            store.save_history(cid, [{"role": "user", "content": "Какой пробег?"}])
            ch = Mock(send=AsyncMock(side_effect=RuntimeError("send unavailable")),
                      typing=AsyncMock(), notify_owner=AsyncMock())
            with patch.object(llm, "reply", AsyncMock(return_value="Пробег 50 000 км.")):
                try:
                    await main._answer_locked(ch, cid, ["Какой пробег?"])
                except RuntimeError:
                    pass
            assert not store.silence_handled(store.load_doc(cid))
            assert main.waiting_for_bot(cid)
            with patch.object(llm, "reply", AsyncMock(side_effect=llm.LlmError("temporary failure"))):
                await main._answer_locked(ch, cid, ["Какой пробег?"])
            assert not store.silence_handled(store.load_doc(cid))
            assert main.waiting_for_bot(cid)
    asyncio.run(run())


def test_oct14_silence_concurrent_incoming():
    import asyncio
    from unittest.mock import AsyncMock, Mock, patch
    from tools.rehearse import Sandbox
    from bot import main, store, llm
    async def run():
        with Sandbox():
            cid = "av:oct14-concurrent"
            hist = [{"role": "user", "content": "Ок жду"}]
            store.save_history(cid, hist)
            async def model(*args, **kwargs):
                store.save_history(cid, hist + [{"role": "user", "content": "А какой пробег?"}])
                return "[[ТИШИНА]]"
            ch = Mock(send=AsyncMock(), typing=AsyncMock(), notify_owner=AsyncMock())
            with patch.object(llm, "reply", side_effect=model):
                await main._answer_locked(ch, cid, ["Ок жду"])
            assert not store.silence_handled(store.load_doc(cid))
            assert main.waiting_for_bot(cid)
    asyncio.run(run())


def test_oct14_report_handoff_and_legal_context():
    import asyncio
    from tools.rehearse import replay
    from bot import nudge
    for text in ("Автотека есть, просто если юрлицо уйдет в банкротство",
                 "Она раньше была в лизинге?", "Кто сейчас собственник, юрлицо?",
                 "Кто сейчас собственник?", "На кого оформлена машина?", "По ПТС на ком машина?"):
        assert nudge.document_question(text)
    async def run():
        for question in ("Направте тогда автотеку тут в сообщении",
                         "Автотека есть, просто если юрлицо уйдет в банкротство"):
            result = await replay({"messages": []}, question, raw="Напишите номер телефона")
            assert result["sent"] and result["capture"] == 1 and not result["paused"]
    asyncio.run(run())
    from tools.rehearse import Sandbox
    from bot import crm
    from bot.alerts import brief_from_history
    hist = [{'role': 'user', 'content': 'Есть фото ДТП?'},
            {'role': 'assistant', 'content': 'Давайте созвонимся'},
            {'role': 'user', 'content': 'Ответьте просто на вопросы для начала'}]
    with Sandbox():
        snap = crm.snapshot('av:handover-test', hist, 'handoff')
        assert snap['wait'] == 'chat'
        note = crm.handover_from_history(hist, {**snap, 'phone': '79000000000'})
        assert 'Нужно ответить в чате' in note and 'Клиент: Есть фото ДТП?' in note
        assert 'Бот: Давайте созвонимся' in note
        assert 'Ответить в текущем чате' in brief_from_history(hist)
    assert not nudge.history_wants_write_here(hist + [{'role': 'user', 'content': 'Теперь позвоните мне'}])


def test_oct14_picked_does_not_rewind_sales():
    from unittest.mock import patch
    from bot import crm
    a = crm.amo_client
    widget = {"id": 321, "pipeline_id": a.PIPELINE_SALES, "status_id": a.STATUS_IN_WORK,
              "_embedded": {"contacts": [{"id": 123}]}}
    doc = {"crm": {"alert": {"picked": "button", "picked_amo": 111}}}
    with patch.object(a, "find_unsorted_uid", return_value=""), \
         patch.object(a, "move_lead_to_sales") as move, \
         patch.object(a, "add_note"), patch.object(crm, "_bind_lead", return_value={}), \
         patch.object(crm, "_verified_marketplace_lead", return_value=widget), \
         patch.object(crm, "_marketplace_contact_id", return_value=123):
        crm._adopt_widget({"chat_id":"av:stage-test", "channel":"Авито", "url":""}, doc, widget)
        move.assert_not_called()


def test_oct14_old_note_identity_recovery_preserves_pause():
    import asyncio
    from unittest.mock import AsyncMock, Mock
    from tools.rehearse import Sandbox
    from bot import autoru_loop as ar, store
    async def run():
        with Sandbox():
            cid = 'ar:old-room'
            store.save_doc(cid, {'autoru': {'title': 'Haval Jolion'},
                'crm': {'note_pending': [{'id': 'old-out', 'text': 'Бот: ответ'}]}})
            store.pause(cid, 'менеджер')
            api = Mock(messages=AsyncMock(return_value=[
                {'author': 'buyer-id', 'payload': {'content_type': 'TEXT_PLAIN', 'value': 'Здравствуйте'}},
                {'author': 'seller-id', 'payload': {'content_type': 'TEXT_PLAIN', 'value': 'Ответ'}}]))
            await ar.recover_customer_identity(api, {'id': 'old-room', 'me': 'seller-id'})
            await ar.recover_customer_identity(api, {'id': 'old-room', 'me': 'seller-id'})
            doc = store.load_doc(cid)
            assert doc['autoru']['customer_id'] == 'buyer-id'
            assert store.is_paused(cid) and doc['crm']['note_pending']
            assert api.messages.await_count == 1
            assert doc['messages'] == []
    asyncio.run(run())


def test_oct14_autoru_binding_requires_identity_and_listing():
    from unittest.mock import patch
    from bot import crm
    a = crm.amo_client
    url = 'https://auto.ru/cars/used/sale/haval/jolion/1133975625-500d0436/'
    assert a.listing_item_id(url) == '1133975625-500d0436'
    row = {'source_uid': 'amojo:amo.ext.123:uuid', 'metadata': {'from': 'buyer-id'},
           '_embedded': {'leads': [{'id': 123}]}}
    lead = {'id': 123, 'pipeline_id': a.PIPELINE_TECH, 'status_id': a.STATUS_TECH_CHAT,
            '_embedded': {'contacts': [{'id': 77}]}, 'custom_fields_values': [{'field_id': a.FIELD_LISTING_URL, 'values': [{'value': url}]}]}
    with patch.object(a, 'all_unsorted', return_value=[row]), patch.object(a, 'get_lead', return_value=lead):
        assert a.autoru_bound_lead('room-id', 'buyer-id', url) == 123
        assert a.autoru_bound_lead('room-id', 'another-buyer', url) is None
        assert a.autoru_bound_lead('room-id', 'buyer-id', url.replace('1133975625', '9999999999')) is None
        assert a.autoru_bound_lead('room-id', 'another-buyer', url, ['buyer-id']) is None


def test_oct22_no_phone_no_sales():
    from unittest.mock import patch
    from bot import crm
    for channel in ("Авито", "Авто.ру", "Telegram"):
        for reason in ("handoff", "media", "phone", "complaint", "stuck", "aftersale"):
            snap = {"channel": channel, "phone": "", "reason": reason, "chat_id": "av:test"}
            doc = {"crm": {"lead_id": 123}}
            with patch.object(crm.amo_client, "find_widget_lead", return_value={"id": 123}), patch.object(
                crm.amo_client, "request", side_effect=AssertionError("CRM mutation without phone")
            ):
                crm.ensure_lead(snap, doc)
            assert doc == {"crm": {"lead_id": 123}}
    snap = {"chat_id": "av:test", "channel": "Авито", "phone": "", "reason": "handoff",
            "ask": "Есть фото ДТП?", "chat_url": "https://test.amocrm.ru/leads/detail/123",
            "url": "https://avito.ru/car"}
    doc = {}
    crm._start_alert(doc, snap, True)
    card = format_alert(doc["crm"]["alert"]["snap"])
    assert "Есть фото ДТП?" in card and "Переписка в amoCRM" in card
    assert "живой менеджер" not in card
    assert asked_torg([{"role": "user", "content": "Готов забрать за 6 000 000 руб. наличными )!"}])


def test_oct26_autoru_health_alerts():
    import asyncio
    import copy
    import httpx
    from unittest.mock import AsyncMock, Mock, patch
    from bot import autoru_loop as ar

    async def run():
        disk = {}
        def save(state):
            disk.clear()
            disk.update(copy.deepcopy(state))
        api = Mock(own_offers=AsyncMock(return_value={}), rooms=AsyncMock(return_value=[]))
        api._use_cabinet.return_value = True
        channel = Mock(notify_owner=AsyncMock())
        async def tick(now, error=None, offers_error=None):
            api.rooms.side_effect = error
            api.own_offers.side_effect = offers_error
            with patch.object(ar.time, "time", return_value=now):
                await ar.poll_once(api, channel, Mock(), {})
        with patch.object(ar, "load_state", side_effect=lambda: copy.deepcopy(disk)), \
             patch.object(ar, "save_state", side_effect=save):
            error = ar.AutoruError("POST chat 403 NO_AUTH secret-must-not-be-shown")
            await tick(10000, error)
            await tick(10060, error)
            assert not channel.notify_owner.called
            await tick(10120, error)
            assert channel.notify_owner.call_count == 1
            message = channel.notify_owner.call_args.args[0]
            assert "кабинета" in message and "авторизации" in message
            assert "secret" not in message
            await tick(10180)
            assert channel.notify_owner.call_count == 1  # recovery needs sustained success
            await tick(10240)
            assert channel.notify_owner.call_count == 2
            assert "восстановлено" in channel.notify_owner.call_args.args[0]
            assert "health" not in disk and disk["health_notified_at"] == 10120
            # A fresh loaded state still throttles another incident after recovery.
            for now in (10300, 10360, 10420):
                await tick(now, error)
            assert channel.notify_owner.call_count == 2
            await tick(13720, offers_error=httpx.ReadTimeout("private-url"))
            assert channel.notify_owner.call_count == 3
            message = channel.notify_owner.call_args.args[0]
            assert "объявлений API" in message and "сетевая" in message
            assert "private-url" not in message
            # A one-off error heals without either failure or recovery spam.
            disk.clear()
            channel.notify_owner.reset_mock()
            await tick(15000, error)
            await tick(15060)
            await tick(15120)
            assert not channel.notify_owner.called and "health" not in disk
    asyncio.run(run())


def test_oct27_taken_working_time():
    from bot.alerts import working_wait, format_done
    assert working_wait("2026-10-26T23:00:00+03:00", "2026-10-27T11:10:00+03:00") == "1 ч 10 мин"
    assert working_wait("2026-10-26T19:50:00+03:00", "2026-10-27T10:20:00+03:00") == "30 мин"
    assert working_wait("2026-10-26T23:00:00+03:00", "2026-10-27T09:00:00+03:00") == "0 мин"
    assert working_wait("", "") == ""
    assert "DIVO (1 ч 10 мин)" in format_done({}, "", "1 ч 10 мин")
    assert "Взял <b>&lt;Никита&gt;</b>" in format_taken({}, "<Никита>", "11:10")


if __name__ == "__main__":
    test_oct27_taken_working_time()
    test_oct26_autoru_health_alerts()
    test_oct22_no_phone_no_sales()
    test_oct14_old_note_identity_recovery_preserves_pause()
    test_oct14_autoru_binding_requires_identity_and_listing()
    test_oct14_silence_and_new_message()
    test_oct14_real_jolion_and_vat()
    test_oct14_picked_keeps_crm_retry()
    test_oct14_note_requires_readback()
    test_oct14_note_retry_without_duplicate()
    test_oct14_silence_does_not_hide_errors()
    test_oct14_silence_concurrent_incoming()
    test_oct14_report_handoff_and_legal_context()
    test_oct14_picked_does_not_rewind_sales()
    test_restart_preserves_marketplace_incoming()
    test_payment_refusal_keeps_dialog_open()
    test_cash_only_priority_and_stale_card()
    test_promised_action_suspends_nudge()
    test_needs_reply()
    test_phone()
    test_urgent_reason()
    test_brief_skips_listing_spec()
    test_unsolicited()
    test_greeting_and_paper()
    test_after_contact_no_push()
    test_alert_always_has_button()
    test_now_call()
    test_where_choice()
    test_merge_user_chunks()
    test_reasons()
    test_alert_text()
    test_pings()
    test_nudge_after_hours()
    test_nudge_step_cooldown()
    test_prior_thread()
    test_widget_score()
    test_widget_picks_chat_not_newer_twin()
    test_amo_owner()
    test_llm_pause_reason()
    test_llm_outage_not_a_group_alert()
    test_autoru_note_finds_room()
    test_autoru_prior()
    test_focus_autoru()
    test_listing_context_cleanup()
    test_avito_history_and_shot()
    test_dialog_ids()
    test_tradein_vin_phone()
    test_in_stock_dedupe()
    test_tiggo_match_and_messenger()
    test_mercedes_class_not_confused()
    test_owner_legal()
    test_no_connection_excuse()
    test_autoteka_missing_used_vs_new()
    test_speak_damage_no_false_dtp()
    test_many_paints()
    test_two_vins_and_phone()
    test_claim_twice()
    test_sales_lead_gets_phone()
    test_one_card_per_phone()
    test_persist_media_without_nags()
    test_stop_nudge_on_closed_and_voice()
    test_vat_from_listing_without_cme_flag()
    test_dead_post_leaves_queue()
    test_nudge_stops_when_blocked()
    test_catchup_returns_to_client()
    test_invite_survives_cleanup()
    test_dash_keeps_clause_whole()
    test_phrasing_leaks()
    test_max_refusal_keeps_sense()
    test_listing_price_not_neighbor()
    test_autoteka_link_hides_damage()
    print("ok")


def test_nov02_strict_customer_identity():
    """Names, same car, cached lead and fuzzy phone result never authorize writes."""
    from unittest.mock import patch
    from bot import crm
    a = crm.amo_client
    url = 'https://avito.ru/moskva/avtomobili/bora_8435665780'
    lead = {'id': 47056388, 'pipeline_id': a.PIPELINE_TECH, 'status_id': a.STATUS_TECH_CHAT,
            '_embedded': {'contacts': [{'id': 56702970}]},
            'custom_fields_values': [{'field_id': a.FIELD_LISTING_URL, 'values': [{'value': url}]}]}
    def row(lid, md, channel='avito'):
        return {'source_uid': 'amojo:'+channel+':uuid', 'metadata': md,
                '_embedded': {'leads': [{'id': lid}]}}
    with patch.object(a, 'all_unsorted', return_value=[row(47056388, {'from': 'Дмитрий'})]), \
         patch.object(a, 'get_lead', return_value=lead):
        assert a.find_widget_lead(peer='Дмитрий', car='Bora', channel='Авито', url=url, chat_id='av:actual') is None
    exact = row(47056388, {'provider_chat_id': 'actual'})
    with patch.object(a, 'all_unsorted', return_value=[exact]), patch.object(a, 'get_lead', return_value=lead):
        assert a.find_widget_lead(peer='Другое имя', channel='Авито', url=url, chat_id='av:actual')['id'] == 47056388
        assert a.find_widget_lead(channel='Авито', url=url, chat_id='av:other') is None
        assert a.find_widget_lead(channel='Авито', url=url+'9', chat_id='av:actual') is None
    duplicate = row(47078650, {'provider_chat_id': 'actual'})
    with patch.object(a, 'all_unsorted', return_value=[exact, duplicate]), \
         patch.object(a, 'get_lead', side_effect=lambda lid: dict(lead, id=lid)):
        assert a.find_widget_lead(channel='Авито', url=url, chat_id='av:actual') is None
    with patch.object(a, 'all_unsorted', return_value=[row(47056388, {'from': 'Дмитрий'}, 'amo.ext.123')]), \
         patch.object(a, 'get_lead', return_value=lead):
        assert a.autoru_bound_lead('room', 'opaque-id', url, ['Дмитрий']) is None
    snap = {'channel': 'Авито', 'chat_id': 'av:actual', 'phone': '79000002416', 'url': url}
    doc = {'chat_id': 'av:actual', 'crm': {'lead_id': 47056388, 'contact_id': 56702970}}
    with patch.object(a, 'all_unsorted', return_value=[]), patch.object(a, 'get_lead', return_value=lead), \
         patch.object(a, 'write', side_effect=AssertionError('unverified CRM write')):
        try:
            crm.ensure_lead(dict(snap), doc)
        except RuntimeError as exc:
            assert "phone evidence" in str(exc)
        else:
            raise AssertionError("unproven phone accepted")
        assert not doc['crm'].get('lead_id')
        crm._apply_phone_to_doc(snap, {'crm': {'lead_id': 47056388, 'contact_id': 56702970}})
    with patch.object(a, 'request', return_value=(200, {'_embedded': {'contacts': [
        {'id': 1, 'name': 'Дмитрий'},
        {'id': 2, 'custom_fields_values': [{'field_code': 'PHONE', 'values': [{'value': '+7 900 000 24 16'}]}]}
    ]}})):
        assert a.find_contact('89000002416')['id'] == 2
    with patch.object(a, 'request', return_value=(200, {'_embedded': {'contacts': [{'id': 1}]}})):
        assert a.find_contact('89000002416') is None
    binding = {'version': 1, 'chat_id': 'av:actual', 'channel': 'Авито', 'item_id': '8435665780',
               'lead_id': 47056388, 'contact_id': 56702970}
    with patch.object(a, 'all_unsorted', return_value=[]), patch.object(a, 'get_lead', return_value=lead):
        assert crm._verified_marketplace_lead(snap, {'crm': {'verified_binding': binding}})['id'] == 47056388
        assert crm._verified_marketplace_lead(dict(snap, chat_id='av:other'), {'crm': {'verified_binding': binding}}) is None
    # Append a new phone; do not overwrite an existing confirmed one.
    with patch.object(a, 'get_contact', return_value={'custom_fields_values': [
            {'field_code': 'PHONE', 'values': [{'value': '+79000009999', 'enum_code': 'WORK'}]}]}), \
         patch.object(a, 'write') as write:
        a.set_contact_phone(1, '79000002416')
        assert len(write.call_args.args[1][0]['custom_fields_values'][0]['values']) == 2


def test_nov02_unverified_button_cannot_change_crm():
    import asyncio
    from unittest.mock import patch, AsyncMock
    from tools.rehearse import Sandbox
    from bot import crm, store
    async def run():
        with Sandbox():
            cid = 'av:identity-regression'
            store.save_doc(cid, {'crm': {'lead_id': 47056388, 'alert': {'active': True,
                'snap': {'channel': 'Авито', 'chat_id': cid, 'lead_id': 47056388, 'phone': '79000002416'}}}})
            with patch.object(crm, '_verified_marketplace_lead', return_value=None), \
                 patch.object(crm.amo_client, 'resolve_responsible', return_value=13334858), \
                 patch.object(crm.amo_client, 'user_name', return_value='Никита'), \
                 patch.object(crm.amo_client, 'set_lead_status', side_effect=AssertionError('wrong deal modified')), \
                 patch.object(crm.amo_client, 'add_note', side_effect=AssertionError('wrong deal note')), \
                 patch.object(crm, '_finish_message', AsyncMock()), patch.object(crm, '_sweep_posts', AsyncMock()):
                assert await crm.claim(cid, 'Никита', '12:00', user={'id': 212666249})
                assert store.load_doc(cid)['crm']['alert']['picked'] == 'button'
    asyncio.run(run())
    assert crm._marketplace_contact_id({'_embedded': {'contacts': [{'id': 1}, {'id': 2}]}}) is None
    assert crm._marketplace_contact_id({'_embedded': {'contacts': [{'id': 1}, {'id': 2}]}, '_provider_contact_id': 2}) == 2


def test_nov03_owned_creation_and_lost_response():
    from unittest.mock import patch
    from contextlib import ExitStack
    from tools.rehearse import Sandbox
    from bot import crm, store
    a = crm.amo_client
    leads = {}; contacts = []; fail = [False]; posts = []
    def create_contact(name, phone, **kw):
        contacts.append(kw["marker"])
        return 100 + len(contacts)
    def create_lead(**kw):
        lid = 200 + len(leads)
        row = {"id": lid, "pipeline_id": a.PIPELINE_SALES, "status_id": a.STATUS_NEW,
               "_embedded": {"contacts": [{"id": kw["contact_id"]}], "tags": [{"name": kw["marker"]}]},
               "custom_fields_values": [{"field_id": a.FIELD_LISTING_URL, "values": [{"value": kw["fields"][a.FIELD_LISTING_URL]}]}]}
        leads[lid] = row; posts.append(lid)
        if fail[0]:
            fail[0] = False
            raise a.AmoError(0, "response lost after commit")
        return row
    def prepare(cid):
        doc = {"chat_id": cid, "messages": [{"role": "user", "content": "Мой телефон 79001112233"}],
               "avito": {"url": "https://avito.ru/car_1234567890"}}
        store.save_doc(cid, doc)
        return store.load_doc(cid), {"chat_id": cid, "channel": "Авито", "name": "Дмитрий",
                                    "phone": "79001112233", "url": doc["avito"]["url"]}
    with Sandbox(), ExitStack() as stack:
        stack.enter_context(patch.object(a, "find_widget_lead", return_value=None))
        stack.enter_context(patch.object(a, "create_contact", side_effect=create_contact))
        stack.enter_context(patch.object(a, "create_lead", side_effect=create_lead))
        stack.enter_context(patch.object(a, "get_lead", side_effect=lambda lid: leads[lid]))
        stack.enter_context(patch.object(a, "set_contact_phone"))
        stack.enter_context(patch.object(a, "add_note", side_effect=AssertionError("must queue notes")))
        stack.enter_context(patch.object(a, "owned_entity", side_effect=lambda kind, marker, since: next(
            (r for r in leads.values() if r["_embedded"]["tags"][0]["name"] == marker), None)))
        d, snap = prepare("av:first")
        result = crm.ensure_lead(snap, d); store.save_doc("av:first", d)
        assert result["lead_id"] == 200
        crm.ensure_lead(dict(snap), store.load_doc("av:first"))
        assert len(posts) == 1
        # Same name AND same phone are not identity of a different provider chat.
        d2, snap2 = prepare("av:second")
        fail[0] = True
        try: crm.ensure_lead(snap2, d2)
        except a.AmoError: pass
        else: raise AssertionError("lost-response fixture did not fire")
        recovered = store.load_doc("av:second")
        result2 = crm.ensure_lead(snap2, recovered)
        assert result2["lead_id"] == 201 and len(posts) == 2 and len(contacts) == 2
        assert contacts[0] != contacts[1]
        d3 = {"chat_id": "av:third", "messages": []}
        result3 = crm.ensure_lead({"chat_id": "av:third", "channel": "Авито", "phone": ""}, d3)
        assert not result3.get("lead_id") and len(posts) == 2


def test_nov03_history_phone_and_atomic_recovery():
    from tools.rehearse import Sandbox
    from bot import store, crm
    with Sandbox():
        cid = 'av:durable'
        history = [{"role": "user", "content": "79001112233"}] + [
            {"role": "assistant", "content": "Ответ %s" % i} for i in range(60)]
        store.save_doc(cid, {"messages": history})
        d = store.load_doc(cid)
        assert len(d['messages']) == 61 and crm.proven_phone(d) == '79001112233'
        d['messages'] = d['messages'][-40:]
        store.save_doc(cid, d)
        assert crm.proven_phone(store.load_doc(cid)) == '79001112233'
        store._history_path(cid).write_text('{broken')
        restored = store.load_doc(cid)
        assert crm.proven_phone(restored) == '79001112233'
        store._history_path('av:no-backup').write_text('{broken')
        try: store.load_doc('av:no-backup')
        except RuntimeError: pass
        else: raise AssertionError('corruption silently became empty history')


def test_nov03_nudge_preserves_sent_id():
    import asyncio
    from unittest.mock import patch, AsyncMock
    from tools.rehearse import Sandbox
    from bot import main, crm, store, nudge
    class Channel:
        async def send(self, cid, text):
            crm.remember_out(cid, {'id': 'sent-nudge', 'created': 100})
    async def run():
        with Sandbox():
            cid = 'av:nudge-regression'
            store.save_doc(cid, {'messages': [{'role': 'user', 'content': 'Интересует машина'}, {'role': 'assistant', 'content': 'Машина в наличии'}],
                                'avito': {'title': 'BMW X6'}, 'nudge': {'waiting': True}})
            with patch.object(main, '_nudge_channel', return_value=Channel()), \
                 patch.object(main, 'type_and_wait', AsyncMock()), \
                 patch.object(nudge, 'ready_to_send', return_value=1), \
                 patch.object(main.avito_match, 'match_card', return_value={'title': 'BMW X6'}):
                await main.send_nudge(cid)
            d = store.load_doc(cid)
            assert 'sent-nudge' in d['crm']['out_ids']
            assert not crm.on_foreign_out(cid, {'id': 'sent-nudge', 'direction': 'out', 'created': 100,
                                               'content': {'text': 'Напоминание'}})
            assert not store.is_paused(cid)
    asyncio.run(run())


def test_nov03_html_thanks_and_taken_status():
    from unittest.mock import patch
    from tools.rehearse import Sandbox
    from bot import main, store, autoru_loop
    from bot.alerts import format_done
    msg = {'is_me': True, 'payload': {'content_type': 'TEXT_HTML', 'value': '<p>Уже ответил</p>'}}
    assert autoru_loop._usable(msg)
    assert autoru_loop.had_prior_correspondence([msg], 10)
    assert autoru_loop.message_text(dict(msg, is_me=False)) == 'Уже ответил'
    assert 'Взял в работу' in format_done({}, 'Взял Никита', '1 ч 10 мин', taken=True)
    with Sandbox():
        store.save_doc('av:thanks', {'messages': [{'role': 'user', 'content': 'Спасибо, пришлите видео'}]})
        assert main.waiting_for_bot('av:thanks')


def test_nov03_claim_retry():
    import asyncio
    from unittest.mock import patch
    from tools.rehearse import Sandbox
    from bot import crm, store
    a = crm.amo_client
    lead = {'id': 23, 'status_id': a.STATUS_NEW, 'responsible_user_id': 1}
    async def run():
        with Sandbox():
            cid = 'av:claim'
            store.save_doc(cid, {'crm': {'lead_id': 23, 'claim_pending': {'responsible': 9, 'who': 'Никита', 'at': '2026-11-03'},
                                       'alert': {'snap': {'channel': 'Авито'}}}})
            with patch.object(crm, '_verified_marketplace_lead', return_value=lead), \
                 patch.object(a, 'set_lead_status', side_effect=RuntimeError('offline')):
                await crm.flush_claim(cid)
            assert store.load_doc(cid)['crm']['claim_pending']
            def update(*args, **kwargs):
                lead.update(status_id=a.STATUS_IN_WORK, responsible_user_id=9)
                return lead
            with patch.object(crm, '_verified_marketplace_lead', return_value=lead), \
                 patch.object(a, 'set_lead_status', side_effect=update), \
                 patch.object(a, 'get_lead', return_value=lead):
                await crm.flush_claim(cid)
            d = store.load_doc(cid)
            assert 'claim_pending' not in d['crm'] and d['crm']['note_pending']
    asyncio.run(run())


def test_nov03_avito_same_second_cursor():
    import asyncio,copy
    from unittest.mock import patch, AsyncMock
    from tools.rehearse import Sandbox
    from bot import avito_loop as loop, crm, store
    state = {'allow': ['same-second'], 'cursor': {'same-second': 100}, 'cursor_ids': {'same-second': ['one']}}
    rows = [{'id': 'one', 'created': 100, 'direction': 'in', 'content': {'text': 'Первый вопрос'}},
            {'id': 'two', 'created': 100, 'direction': 'in', 'content': {'text': 'Второй вопрос'}}]
    class API:
        async def chats(self, **kwargs): return [{'id': 'same-second', 'last_message': rows[-1]}]
        async def messages(self, *args, **kwargs): return list(rows)
    scheduled=[];pending={}
    async def run():
        with Sandbox():
            store.save_doc('av:same-second', {'messages': [{'role': 'user', 'content': 'Первый вопрос'}]})
            with patch.object(loop, 'load_state', side_effect=lambda: copy.deepcopy(state)), \
                 patch.object(loop, 'save_state', side_effect=lambda value: state.update(value)), \
                 patch.object(loop, 'remember_listing', AsyncMock()), \
                 patch.object(crm, 'capture_if_urgent', AsyncMock(return_value='')):
                await loop.poll_once(API(), None, lambda *a: scheduled.append(a), pending)
                await loop.poll_once(API(), None, lambda *a: scheduled.append(a), pending)
            assert pending['av:same-second'] == ['Второй вопрос'] and len(scheduled) == 1
    asyncio.run(run())


def test_nov03_stale_stock_claims_are_qualified():
    from pathlib import Path
    from tempfile import TemporaryDirectory
    from unittest.mock import patch
    from bot import prompt
    with TemporaryDirectory() as root:
        p = Path(root) / 'KB/сток/СТОК.md'
        p.parent.mkdir(parents=True)
        p.write_text('повреждения: ДТП не было, кузов не чинили')
        with patch.object(prompt.settings, 'workspace', Path(root)):
            text = prompt._read('KB/сток/СТОК.md')
        assert 'ДТП не было' not in text and 'по отчёту' in text.lower()


def test_nov03_deep_scan_does_not_contact_archive():
    from unittest.mock import patch
    from bot import store
    state = {'allow': []}
    with patch('time.time', return_value=2_000_000):
        assert store.defer_historical_discovery(state, 'old', 1)
        assert state['historical_review']['old'] == 1
        assert not store.defer_historical_discovery(state, 'new', 1_999_999)
        state['allow'] = ['old']
        assert not store.defer_historical_discovery(state, 'old', 1)


def test_nov03_transcript_never_uses_seller_phone_as_client():
    from bot.crm import transcript_actor
    source={'me':'dealer-id','customer_id':'buyer-id'}
    assert transcript_actor({'author':'dealer-id'}, avito=False, source=source, own_ids=set()) == 'Салон'
    assert transcript_actor({'author':'buyer-id'}, avito=False, source=source, own_ids=set()) == 'Клиент'
    assert transcript_actor({'author':'unknown'}, avito=False, source=source, own_ids=set()) == 'Автор не подтверждён'
    assert transcript_actor({'author':'dealer-id'}, avito=False, source={}, own_ids=set()) != 'Клиент'
    assert transcript_actor({'type':'system','direction':'in'}, avito=True, source={}, own_ids=set()) != 'Клиент'


def test_nov03_autoru_same_second_cursor():
    import asyncio,copy
    from unittest.mock import patch,AsyncMock,Mock
    from tools.rehearse import Sandbox
    from bot import autoru_loop as loop,crm,store
    state={'allow':['same-second'],'cursor':{'same-second':100},'cursor_ids':{'same-second':['one']}}
    rows=[{'id':'one','created':100,'author':'buyer','payload':{'content_type':'TEXT_PLAIN','value':'Первый вопрос'}},
          {'id':'two','created':100,'author':'buyer','payload':{'content_type':'TEXT_PLAIN','value':'Второй вопрос'}}]
    api=Mock(own_offers=AsyncMock(return_value={}),
             rooms=AsyncMock(return_value=[{'id':'same-second','me':'seller','last_message':rows[-1]}]),
             messages=AsyncMock(return_value=rows))
    async def run():
        with Sandbox(), patch.object(loop,'is_offer_room',return_value=True), \
             patch.object(loop,'we_sell',return_value=True), patch.object(loop,'source_id',return_value=''), \
             patch.object(loop,'recover_customer_identity',AsyncMock()), \
             patch.object(loop,'listing_from_room',return_value={}), patch.object(loop,'remember_listing',AsyncMock()), \
             patch.object(loop,'load_state',side_effect=lambda:copy.deepcopy(state)), \
             patch.object(loop,'save_state',side_effect=lambda value:state.update(value)), \
             patch.object(crm,'capture_if_urgent',AsyncMock(return_value='')):
            pending={};schedule=Mock()
            await loop.poll_once(api,Mock(),schedule,pending)
            await loop.poll_once(api,Mock(),schedule,pending)
            assert pending['ar:same-second']==['Второй вопрос'] and schedule.call_count==1
    asyncio.run(run())


def test_nov05_archive_failure_keeps_new_messages():
    import asyncio, copy, time, httpx
    from unittest.mock import patch, AsyncMock, Mock
    from tools.rehearse import Sandbox
    from bot import avito_loop as loop, crm, store
    from bot.avito import AvitoError
    async def run(error):
        state = {'allow': ['fresh'], 'cursor': {}, 'scan_offset': 1100}
        row = {'id': 'incoming', 'created': int(time.time()), 'direction': 'in', 'content': {'text': 'Когда можно приехать?'}}
        head = [{'id': 'fresh', 'last_message': row}] + [{'id': 'a2u-system-%s' % i} for i in range(99)]
        api = Mock(chats=AsyncMock(side_effect=lambda **kw: head if not kw.get('offset') else fail(error)), messages=AsyncMock(return_value=[row]))
        with Sandbox(), patch.object(loop, 'load_state', side_effect=lambda: copy.deepcopy(state)), \
             patch.object(loop, 'save_state', side_effect=lambda d: state.update(d)), \
             patch.object(loop, 'remember_listing', AsyncMock()), \
             patch.object(crm, 'capture_if_urgent', AsyncMock(return_value='')):
            scheduled=Mock();pending={}
            await loop.poll_once(api, None, scheduled, pending)
            await loop.poll_once(api, None, scheduled, pending)
            assert pending['av:fresh'] == ['Когда можно приехать?']
            assert scheduled.call_count == 1
            assert state['scan_offset'] == 100
            assert state['cursor']['fresh'] == row['created']
            if getattr(error, 'status_code', None) == 400:
                assert state['scan_max_offset'] == 1000
            else:
                assert 'scan_max_offset' not in state
            before=copy.deepcopy(state)
            api.chats=AsyncMock(side_effect=AvitoError('head unavailable',status_code=503))
            await loop.poll_once(api, None, scheduled, pending)
            assert state == before and scheduled.call_count == 1
    def fail(error): raise error
    for error in [AvitoError('archive rejected',status_code=400), AvitoError('unavailable',status_code=503), httpx.ReadTimeout('archive timeout')]:
        asyncio.run(run(error))


def test_nov05_dotted_phone_without_false_identity():
    from bot.nudge import extract_phone,extract_phone_from_history
    assert extract_phone('8.9.0.0.0.0.0.0.0.01') == '79000000001'
    assert not extract_phone('https://avito.ru/item/8.9.0.0.0.0.0.0.0.01')
    assert not extract_phone('05.11.2026 10:30')
    assert not extract_phone('8.900.000.000.000')
    assert not extract_phone_from_history([{'role':'user','content':'Это вы звонили?'},{'role':'user','content':'8.9.0.0.0.0.0.0.0.01'}])
    assert not extract_phone_from_history([{'role':'assistant','content':'8.9.0.0.0.0.0.0.0.01'}])


def test_nov05_review_send_no_duplicate_or_stale_reply():
    import asyncio,time
    from pathlib import Path
    from unittest.mock import AsyncMock,Mock
    from tools.rehearse import Sandbox
    from tools.catchup_waiting import send_reviewed,review_fingerprint
    from bot import store
    async def run():
        with Sandbox():
            cid='av:review';history=[{'id':'in','role':'user','content':'Вопрос','at':int(time.time())}]
            expected=review_fingerprint(history);journal=store.settings.state_dir/'review-journal.json'
            async def sent(*args):
                history.append({'id':'out','role':'assistant','content':'Ответ','at':int(time.time())})
                store.save_doc(cid,{'crm':{'out_ids':['out']}})
            channel=Mock(send=AsyncMock(side_effect=sent));reader=AsyncMock(side_effect=lambda:list(history))
            first=await send_reviewed(channel,cid,'Ответ',expected,reader,journal)
            assert first['status']=='confirmed'
            again=await send_reviewed(channel,cid,'Ответ',expected,reader,journal)
            assert again==first and channel.send.call_count==1
            changed=await send_reviewed(channel,cid,'Другой',expected,reader,journal)
            assert changed['status']=='changed_skip' and channel.send.call_count==1
            channel.send=AsyncMock(side_effect=RuntimeError('response lost'))
            fresh=review_fingerprint(history)
            lost=await send_reviewed(channel,cid,'Третий',fresh,reader,journal)
            assert lost['status']=='uncertain'
            await send_reviewed(channel,cid,'Третий',fresh,reader,journal)
            assert channel.send.call_count==1
    asyncio.run(run())


def test_nov05_crm_escaped_quotes_readback():
    from bot import crm
    assert crm.note_text_equal('Кузов "не битый"', 'Кузов &quot;не битый&quot;')
    assert not crm.note_text_equal('Не битый', 'Битый')


def test_nov05_existing_escaped_note_is_not_posted_again():
    import asyncio
    from unittest.mock import patch, Mock
    from tools.rehearse import Sandbox
    from bot import crm, store
    async def run():
        with Sandbox():
            cid = "av:escaped-regression"
            store.save_doc(cid, {"crm": {"note_pending": [{"id": "transcript:1", "text": 'Кузов "не битый"', "lead_id": 321, "before_id": 10}]}})
            note = {"id": 12, "note_type": "common", "params": {"text": "Кузов &quot;не битый&quot;"}}
            def request(path, *args, **kwargs):
                return (200, note) if path.endswith('/12') else (200, {"_embedded": {"notes": [note]}})
            with patch.object(crm, "_note_lead", return_value=321), patch.object(crm.amo_client, "request", side_effect=request), patch.object(crm.amo_client, "write") as post:
                await crm.flush_notes(cid)
                assert not store.load_doc(cid)["crm"]["note_pending"]
                post.assert_not_called()
    asyncio.run(run())


def test_nov06_provider_vehicle_identity_and_freshness():
    import time
    from datetime import datetime, timezone, timedelta
    from bot import autoru, avito_match as am
    stamp = datetime.now(timezone(timedelta(hours=3))).strftime("%Y-%m-%d %H:%M")
    stock = "> Обновлено: " + stamp + " МСК\n## Audi e-tron 2021\n- VIN: WAUZZZGE8NB003806\n- Марка: Audi\n- Пробег: 28 110 км\n- Цена в объявлении: 5 050 000 руб.\n- Автотека: https://example.invalid/report\n"
    offer = {"id": "offer", "car_info": {"mark": "Audi", "model": "e-tron"},
             "documents": {"year": 2021, "vin": "WAUZZZGE8NB003806"},
             "state": {"mileage": 28110}, "price_info": {"price": 5050000},
             "status": "ACTIVE", "availability": "IN_STOCK"}
    src = autoru.listing_from_offer(offer)
    src["checked_at"] = time.time()
    assert "28 110 км" in src["title"]
    assert am.match_listing(src, stock=stock)
    assert am.availability_evidence(src, stock=stock)
    assert not am.match_listing(dict(src, vin="WAUZZZGE8NB003807"), stock=stock)
    assert not am.match_listing(src, stock=stock + stock)
    for changed in ({"checked_at": time.time()-601}, {"availability": "ON_ORDER"}, {"offer_status": "SOLD"}):
        assert not am.availability_evidence(dict(src, **changed), stock=stock)
    assert not am.availability_evidence(src, stock=stock.replace(stamp, "2020-01-01 12:00"))


def test_nov06_existing_room_refresh_keeps_state():
    import asyncio
    from bot import autoru_loop as ar, store
    from tools.rehearse import Sandbox
    async def run():
        with Sandbox():
            cid = "ar:refresh"
            store.save_doc(cid, {"autoru": {"title": "old", "price": "old", "customer_id": "buyer"},
                                 "messages": [{"role": "user", "content": "В наличии?"}],
                                 "crm": {"lead_id": 123, "note_pending": [{"id": "keep"}]}})
            room = {"id": "refresh", "me": "seller", "subject": {"offer": {"source": {"id": "offer"}}}}
            catalog = {"offer": {"title": "Audi e-tron 2021, 28 110 км", "price": "5 050 000 ₽", "vin": "WAUZZZGE8NB003806", "checked_at": 123}}
            await ar.remember_listing(cid, room, catalog)
            d = store.load_doc(cid)
            assert d["autoru"]["price"] == "5 050 000 ₽" and d["autoru"]["checked_at"] == 123
            assert d["autoru"]["customer_id"] == "buyer" and d["crm"]["note_pending"] == [{"id": "keep"}]
            assert d["messages"][0]["content"] == "В наличии?"
    asyncio.run(run())


def test_nov06_clarification_preserves_reply_and_continuation():
    import asyncio
    from tools.rehearse import replay
    async def run():
        r = await replay({"messages": []}, "Какая комплектация?", raw="Добрый день! Точный список опций уточню у коллеги.")
        assert r["capture"] == 1 and not r["paused"]
        assert any(g in " ".join(r["sent"]) for g in ("Добрый", "Доброе")) and "опций" in " ".join(r["sent"])
        assert "[[" not in " ".join(r["sent"])
        again = await replay({"messages": r["history"]}, "До скольки работаете?", raw="Работаем ежедневно с 10:00 до 20:00.")
        assert "20:00" in " ".join(again["sent"]) and not again["paused"] and again["capture"] == 0
        person = await replay({"messages": []}, "Соедините с живым менеджером", raw="Хорошо")
        assert person["paused"] and person["capture"] == 1
    asyncio.run(run())


def test_nov06_availability_does_not_need_model_or_manager():
    import asyncio
    from unittest.mock import patch, AsyncMock
    from tools.rehearse import replay
    from bot import avito_match as am, llm
    async def run():
        doc = {"messages": [], "autoru": {"title": "Audi e-tron 2021", "item_id": "offer"}}
        with patch.object(am, "availability_evidence", return_value=True), patch.object(llm, "reply", AsyncMock(side_effect=AssertionError("model not needed"))):
            r = await replay(doc, "Добрый день!\nМашина в наличии?")
        assert r["capture"] == 0 and not r["paused"]
        assert "в наличии" in " ".join(r["sent"]) and any(w in " ".join(r["sent"]) for w in ("Добрый", "Доброе", "Доброй", "Здравствуйте"))
    asyncio.run(run())


def test_nov06_measurements_are_not_paint_history():
    import asyncio
    from tools.rehearse import replay
    async def run():
        r = await replay({"messages": []}, "Есть замеры толщиномером?", raw="Окрасов нет")
        assert r["capture"] == 1 and not r["paused"]
        assert "замер" in " ".join(r["sent"]).lower()
        assert "окрасов нет" not in " ".join(r["sent"]).lower()
    asyncio.run(run())


def test_nov06_live_note_for_created_lead_dedupes_archive():
    from tools.rehearse import Sandbox
    from bot import crm, store
    with Sandbox():
        cid = 'ar:note-created'
        store.save_doc(cid, {'crm': {'creation': {'lead_id': 123}}})
        crm.mirror_autoru_line(cid, 'bot', 'Ответ', 'out-1')
        crm.mirror_autoru_line(cid, 'bot', 'Ответ', 'out-1')
        d = store.load_doc(cid)
        assert len(d['crm']['note_pending']) == 1
        d['transcript'] = [{'id': 'out-1', 'who': 'Бот', 'text': 'Ответ'}]
        crm.queue_transcript(d)
        assert len(d['crm']['note_pending']) == 1


def test_nov06_notes_schedule_does_not_block_channel():
    import asyncio
    from unittest.mock import patch
    from bot import crm
    async def run():
        started, release = asyncio.Event(), asyncio.Event()
        calls = []
        async def slow(cid):
            calls.append(cid); started.set(); await release.wait()
        with patch.object(crm, 'flush_notes', slow):
            crm.schedule_notes('ar:schedule-test')
            await started.wait()
            crm.schedule_notes('ar:schedule-test')
            assert calls == ['ar:schedule-test']
            release.set()
            await crm._note_tasks['ar:schedule-test']
    asyncio.run(run())


def test_nov06_missing_binding_keeps_note_and_explains_blocker():
    import asyncio
    from unittest.mock import patch
    from tools.rehearse import Sandbox
    from bot import crm, store
    async def run():
        with Sandbox():
            cid = 'ar:missing-binding'
            crm.mirror_autoru_line(cid, 'bot', 'Ответ', 'out-1')
            with patch.object(crm, '_note_lead', return_value=None), patch.object(crm.amo_client, 'write') as write:
                await crm.flush_notes(cid)
            d = store.load_doc(cid)
            assert d['crm']['note_blocker'] == 'provider_binding_missing'
            assert d['crm']['note_pending'][0]['id'] == 'out-1'
            write.assert_not_called()
    asyncio.run(run())


def test_nov06_note_target_is_not_customer_identity():
    from unittest.mock import patch
    from bot import crm
    d={'autoru':{'url':'https://auto.ru/cars/used/sale/1160099508-1c24e0b7/'},'crm':{'note_target':{
        'source':'owner_confirmed_case','chat_id':'ar:test','talk_id':7137,'contact_id':99,'item_id':'1160099508-1c24e0b7'}}}
    lead={'id':321,'custom_fields_values':[{'field_id':2051461,'values':[{'value':d['autoru']['url']}]}], '_embedded':{'contacts':[{'id':99}]}}
    with patch.object(crm.amo_client,'request',return_value=(200,{'entity_type':'lead','entity_id':321,'contact_id':99,'origin':'amo.ext.31941682'})), patch.object(crm.amo_client,'get_lead',return_value=lead):
        assert crm._note_lead('ar:test',d)==321
    with patch.object(crm.amo_client,'find_widget_lead',return_value=None):
        assert crm._verified_marketplace_lead({'channel':'Авто.ру','chat_id':'ar:test','url':d['autoru']['url']},d) is None
    with patch.object(crm.amo_client,'request',return_value=(200,{'entity_type':'lead','entity_id':321,'contact_id':100})):
        assert crm._note_lead('ar:test',d) is None


def test_nov06_note_post_preserves_new_queue_event():
    import asyncio
    from unittest.mock import patch
    from tools.rehearse import Sandbox
    from bot import crm, store
    async def run():
        with Sandbox():
            cid='ar:late-note'
            crm.mirror_autoru_line(cid,'bot','Первый','one')
            saved={'id':12,'note_type':'common','params':{'text':'Бот: Первый'}}
            def request(path,*args,**kwargs):
                return (200,saved) if path.endswith('/12') else (200,{'_embedded':{'notes':[]}})
            def write(*args,**kwargs):
                crm.mirror_autoru_line(cid,'bot','Второй','two')
                return {'_embedded':{'notes':[{'id':12}]}}
            with patch.object(crm,'_note_lead',return_value=321), patch.object(crm.amo_client,'request',side_effect=request), patch.object(crm.amo_client,'write',side_effect=write):
                await crm.flush_notes(cid)
            d=store.load_doc(cid)
            assert [r['id'] for r in d['crm']['note_pending']]==['two']
            assert d['crm']['autoru_noted']==['one']
    asyncio.run(run())


def test_nov09_exact_message_binding():
    from unittest.mock import patch
    from tools import amo_client as a
    url='https://auto.ru/cars/used/sale/1160689625-301c480b/'
    event={'type':'outgoing_chat_message','entity_type':'contact','entity_id':99,
           'value_after':[{'message':{'id':'exact-uuid','talk_id':7177,'origin':'amo.ext.31941682'}}]}
    talk={'entity_type':'lead','entity_id':321,'contact_id':99,'origin':'amo.ext.31941682'}
    lead={'id':321,'pipeline_id':a.PIPELINE_TECH,'status_id':89803205,
          'custom_fields_values':[{'field_id':a.FIELD_LISTING_URL,'values':[{'value':url}]}],
          '_embedded':{'contacts':[{'id':99}]}}
    def req(path,*args,**kwargs):
        return (200,{'_embedded':{'events':[event]}}) if path.endswith('/events') else (200,talk)
    with patch.object(a,'request',side_effect=req),patch.object(a,'get_lead',return_value=lead):
        assert a.autoru_message_lead([{'id':'exact-uuid','at':1000}],url)['id']==321
        event.update(entity_type='lead',entity_id=321,_embedded={'entity':{'linked_talk_contact_id':99}})
        assert a.autoru_message_lead([{'id':'exact-uuid','at':1000}],url)['id']==321
        event['entity_id']=322
        assert a.autoru_message_lead([{'id':'exact-uuid','at':1000}],url) is None
        event.update(entity_type='contact',entity_id=99)
        assert a.autoru_message_lead([{'id':'other-uuid','at':1000}],url) is None
        event['type']='incoming_chat_message'
        assert a.autoru_message_lead([{'id':'exact-uuid','at':1000}],url) is None
        event['type']='outgoing_chat_message'
        talk['contact_id']=100
        assert a.autoru_message_lead([{'id':'exact-uuid','at':1000}],url) is None
        talk['contact_id']=99
        assert a.autoru_message_lead([{'id':'exact-uuid','at':1000}],url.replace('1160689625','1160689626')) is None
    with patch.object(a,'request',return_value=(403,{})):
        try:a.autoru_message_lead([{'id':'exact-uuid','at':1000}],url)
        except a.AmoError:pass
        else:raise AssertionError('must fail closed')


def test_nov09_recovery_ignores_incoming_refs_and_preserves_state():
    import asyncio
    from unittest.mock import patch,AsyncMock
    from tools.rehearse import Sandbox
    from bot import crm,store
    from bot.autoru import Autoru
    async def run():
        with Sandbox():
            cid='ar:room'
            store.save_doc(cid,{'autoru':{'me':'seller','url':'https://auto.ru/cars/used/sale/1160689625-301c480b/'},'messages':[]})
            msgs=[{'id':'in','room_id':'room','author':'buyer','provided_id':'wrong','created':'2026-11-09T07:00:00Z'},
                  {'id':'out','room_id':'room','author':'seller','me':True,'provided_id':'right','created':'2026-11-09T07:01:00Z'}]
            def resolve(refs,url):
                assert [r['id'] for r in refs]==['right']
                d=store.load_doc(cid);d['messages']=[{'role':'user','content':'Новое сообщение'}];store.save_doc(cid,d)
                return {'id':321,'_provider_contact_id':99,'_provider_talk_id':7177,'_provider_message_id':'right'}
            with patch.object(Autoru,'messages',new=AsyncMock(return_value=msgs)),patch.object(crm.amo_client,'autoru_message_lead',side_effect=resolve):
                await crm.recover_autoru_binding(cid)
            d=store.load_doc(cid)
            assert d['messages'][0]['content']=='Новое сообщение'
            assert d['crm']['verified_binding']['lead_id']==321
            assert not d['crm'].get('creation') and not d['crm'].get('phone')
    asyncio.run(run())


def test_nov09_note_recovery_precedes_slow_manager_poll():
    import asyncio
    from unittest.mock import patch
    from bot import crm
    async def run():
        scheduled=[]
        class SlowBot:
            async def listen(self,**kwargs):
                assert scheduled==['ar:pending']
                raise asyncio.CancelledError()
        with patch.object(crm,'bot',SlowBot()),patch.object(crm.store,'all_chat_ids',return_value=['ar:pending']),patch.object(crm.store,'load_doc',return_value={'crm':{'note_pending':[{'id':'one'}]}}),patch.object(crm,'schedule_notes',side_effect=scheduled.append):
            try:await crm.tick()
            except asyncio.CancelledError:pass
            else:raise AssertionError('poll should be cancelled')
    asyncio.run(run())


def test_nov09_exact_marker_recovery_rejects_ambiguity_and_foreign_contact():
    import hashlib
    from copy import deepcopy
    from unittest.mock import patch
    from tools import amo_client as a
    cid = 'av:marker-recovery'
    url = 'https://avito.ru/moskva/avtomobili/test_1234567890'
    marker = 'DIVO_CHAT_' + hashlib.sha256(cid.encode()).hexdigest()[:32]
    lead = {'id': 10, 'pipeline_id': a.PIPELINE_TECH, 'status_id': 89803205,
            '_embedded': {'contacts': [{'id': 20}], 'tags': [{'name': marker}]},
            'custom_fields_values': [{'field_id': a.FIELD_LISTING_URL, 'values': [{'value': url}]}]}
    def check(rows):
        with patch.object(a, 'request', return_value=(200, {'_embedded': {'leads': rows}})):
            return a.exact_chat_marker_lead(cid, url, 20)
    assert check([deepcopy(lead)])['id'] == 10
    assert check([deepcopy(lead), dict(deepcopy(lead), id=11)]) is None
    wrong = deepcopy(lead); wrong['_embedded']['contacts'] = [{'id': 21}]
    assert check([wrong]) is None
    wrong = deepcopy(lead); wrong['_embedded']['tags'] = [{'name': marker + 'x'}]
    assert check([wrong]) is None
    wrong = deepcopy(lead); wrong['status_id'] = a.STATUS_LOST
    assert check([wrong]) is None
    with patch.object(a, 'request', return_value=(200, {'_embedded': {'leads': [lead]}, '_links': {'next': {}}})):
        assert a.exact_chat_marker_lead(cid, url, 20)['id'] == 10
    with patch.object(a, 'request', return_value=(200, {'_embedded': {'leads': [lead]}, '_links': {'next': {'href': 'next'}}})):
        try:
            a.exact_chat_marker_lead(cid, url, 20)
            raise AssertionError('incomplete pagination accepted')
        except a.AmoError:
            pass


def test_nov09_mixed_consecutive_message_times():
    from tools.amo_client import matching_message_triples as match
    def rows(times, directions, prefix):
        return [{'id': prefix+str(i), 'at': t, 'direction': d} for i,(t,d) in enumerate(zip(times,directions))]
    source=rows([100,110,120],['in','out','in'],'a')
    target=rows([100,110,120],['in','out','in'],'b')
    assert len(match(source,target))==1
    assert match(source,target[:2])==[]
    assert match(source,rows([100,111,120],['in','out','in'],'b'))==[]
    assert match(source,rows([100,110,120],['in','in','in'],'b'))==[]
    assert match(source,rows([100,105,110,120],['in','out','out','in'],'b'))==[]
    assert match(source,rows([100,110,110,120],['in','out','out','in'],'b'))==[]
    assert len(match(source,target+[dict(target[0])]))==1  # repeated event, not a fourth message


def test_nov09_time_candidates_unique_full_scan():
    from unittest.mock import patch
    from tools import amo_client as a
    refs=[{'id':'av'+str(t),'at':t,'direction':d} for t,d in [(100,'in'),(110,'out'),(120,'in')]]
    url='https://avito.ru/moskva/avtomobili/car_1234567890'
    def events(talk):
        return [{'type':'incoming_chat_message' if r['direction']=='in' else 'outgoing_chat_message',
                 'created_at':r['at'],'value_after':[{'message':{'id':str(talk)+r['id'],'origin':'avito','talk_id':talk}}]} for r in refs]
    lead={'id':10,'pipeline_id':a.PIPELINE_TECH,'status_id':89803205,
          '_embedded':{'contacts':[{'id':20}]},
          'custom_fields_values':[{'field_id':a.FIELD_LISTING_URL,'values':[{'value':url}]}]}
    def run(rows,next_page=False):
        def req(path,params=None,**kwargs):
            if path=='/api/v4/events':
                return 200,{'_embedded':{'events':rows},'_links':{'next':{'href':'next'}} if next_page else {}}
            return 200,{'entity_type':'lead','entity_id':10,'contact_id':20,'origin':'avito'}
        with patch.object(a,'request',side_effect=req),patch.object(a,'get_lead',return_value=lead):
            return a.avito_timed_message_lead(refs,url)
    assert run(events(7))['id']==10
    assert run(events(7)+events(8)) is None
    try:
        run(events(7),True)
        raise AssertionError('partial scan accepted')
    except a.AmoError:
        pass


def test_nov09_temporal_handoff_does_not_mutate_crm():
    import asyncio
    from unittest.mock import patch
    from tools.rehearse import Sandbox
    from bot import crm,store
    async def run():
        with Sandbox():
            cid='av:time-link-test'
            d=store.load_doc(cid)
            snap={'chat_id':cid,'channel':'Авито','phone':'79001234567'}
            async def noop(*args,**kwargs):pass
            with patch.object(crm,'refresh_transcript',side_effect=noop),patch.object(crm,'recover_avito_time_link',side_effect=noop),patch.object(crm,'avito_time_link',return_value='https://divomotors.amocrm.ru/leads/detail/123'),patch.object(crm,'ensure_lead',side_effect=AssertionError('CRM write forbidden')):
                result=await crm.ensure_lead_async(snap,d)
                assert result['chat_url'].endswith('/123')
                assert not store.load_doc(cid).get('crm',{}).get('verified_binding')
    asyncio.run(run())


def test_nov09_recent_handoff_scheduled_without_notes_or_binding():
    import asyncio
    from datetime import datetime, timezone
    from unittest.mock import patch
    from bot import crm
    class StopTick(Exception): pass
    class Bot:
        async def listen(self, **kwargs): raise StopTick()
    scheduled=[]
    doc={'crm':{'alert':{'tg':{'chat_id':1,'message_id':2},'started_at':datetime.now(timezone.utc).isoformat()}}}
    async def run():
        with patch.object(crm.store,'all_chat_ids',return_value=['av:test-schedule']),patch.object(crm.store,'load_doc',return_value=doc),patch.object(crm,'schedule_notes',side_effect=scheduled.append),patch.object(crm,'bot',Bot()):
            try: await crm.tick()
            except StopTick: pass
    asyncio.run(run())
    assert scheduled==['av:test-schedule']


def test_nov12_autoru_incoming_correlation():
    from unittest.mock import patch
    from tools import amo_client as a
    room = "268d4425ea6dea91e76be7ad7fea691c"
    url = "https://auto.ru/cars/used/sale/1160689626-7ad634f7/"
    refs = [{"id": str(t), "at": t} for t in [1000, 1020, 1060]]
    def run(delays=(5, 3, 2), name="Human name", talks=(7,), extra=False, partial=False, same_item=True):
        lead = {"id": 10, "pipeline_id": a.PIPELINE_TECH, "status_id": 123,
                "_embedded": {"contacts": [{"id": 20}]},
                "custom_fields_values": [{"field_id": a.FIELD_LISTING_URL, "values": [{"value": url if same_item else "https://auto.ru/cars/used/sale/9999999999-aaaaaaaa/"}]}]}
        def request(path, params=None, **kwargs):
            if path == "/api/v4/events":
                rows = [{"type": "incoming_chat_message", "created_at": r["at"]+d,
                         "value_after": [{"message": {"id": str(t)+r["id"], "talk_id": t, "origin": "amo.ext.31941682"}}]}
                        for t in talks for r, d in zip(refs, delays)]
                if extra:
                    rows.append({"type":"incoming_chat_message", "created_at":1040, "value_after":[{"message":{"id":"extra","talk_id":7,"origin":"amo.ext.31941682"}}]})
                return 200, {"_embedded": {"events": rows}, "_links": {"next": {"href":"next"}} if partial else {}}
            if "contacts" in path:
                return 200, {"id":20, "name":name}
            return 200, {"entity_type":"lead", "entity_id":10, "contact_id":20, "origin":"amo.ext.31941682"}
        with patch.object(a,"request",side_effect=request), patch.object(a,"get_lead",return_value=lead):
            return a.autoru_incoming_lead(room,refs,url)
    assert run()["_correlation_source"] == "autoru_incoming_sequence"
    assert run(name=room)["_correlation_source"] == "autoru_room_id"
    assert run(delays=(5,30,2)) is None
    assert run(talks=(7,8)) is None
    assert run(extra=True) is None
    assert run(same_item=False) is None
    try:
        run(partial=True)
        raise AssertionError("Incomplete pagination accepted")
    except a.AmoError:
        pass
    refs[:] = refs[:2]
    assert run() is None
    assert run(name=room) is not None


def test_nov12_notes_uncertain_does_not_block_later():
    import asyncio
    from unittest.mock import patch
    from tools.rehearse import Sandbox
    from bot import crm,store
    async def run():
        with Sandbox():
            cid="ar:notes-isolation"
            d=store.load_doc(cid)
            d["crm"]={"note_pending":[{"id":"old","text":"first","lead_id":10,"before_id":0,"post_started":1}, {"id":"new","text":"second"}]}
            store.save_doc(cid,d)
            writes=[]
            def request(path,params=None,**kwargs):
                if path.endswith("/99"):
                    return 200,{"id":99,"params":{"text":"second"}}
                return 200,{"_embedded":{"notes":[]}}
            def write(path,body,**kwargs):
                writes.append(body)
                return {"_embedded":{"notes":[{"id":99}]}}
            with patch.object(crm,"_note_lead",return_value=10),patch.object(crm.amo_client,"request",side_effect=request),patch.object(crm.amo_client,"write",side_effect=write):
                await crm._flush_notes_locked(cid)
            state=store.load_doc(cid)["crm"]
            assert len(writes)==1 and writes[0][0]["params"]["text"]=="second"
            assert [r["id"] for r in state["note_pending"]]==["old"]
            assert state["note_receipts"]["new"]["note_id"]==99
    asyncio.run(run())


def test_nov12_notes_definitive_refusal_and_timeout():
    import asyncio
    from unittest.mock import patch
    from tools.rehearse import Sandbox
    from bot import crm,store
    async def run(code):
        with Sandbox():
            cid="ar:notes-error"
            d=store.load_doc(cid);d["crm"]={"note_pending":[{"id":"one","text":"first"}]};store.save_doc(cid,d)
            with patch.object(crm,"_note_lead",return_value=10),patch.object(crm.amo_client,"request",return_value=(200,{"_embedded":{"notes":[]}})),patch.object(crm.amo_client,"write",side_effect=crm.amo_client.AmoError(code,"test")):
                await crm._flush_notes_locked(cid)
            row=store.load_doc(cid)["crm"]["note_pending"][0]
            assert row["error_code"]==code
            assert bool(row.get("post_started")) == (code==0)
    asyncio.run(run(429));asyncio.run(run(0))


def test_nov12_autoru_correlation_link_never_creates_sale():
    import asyncio
    from unittest.mock import patch
    from tools.rehearse import Sandbox
    from bot import crm,store
    async def run():
        with Sandbox():
            cid="ar:link-only"
            d=store.load_doc(cid);d["crm"]={"note_target":{"source":"autoru_incoming_sequence"}};store.save_doc(cid,d)
            async def noop(*args,**kwargs):pass
            with patch.object(crm,"recover_autoru_binding",side_effect=noop),patch.object(crm,"_note_lead",return_value=321),patch.object(crm,"ensure_lead",side_effect=AssertionError("Sale mutation forbidden")):
                r=await crm.ensure_lead_async({"chat_id":cid,"channel":"Авто.ру"},d)
                assert r["chat_url"].endswith("/321")
    asyncio.run(run())


def test_nov12_new_exact_binding_used_before_handoff():
    import asyncio
    from unittest.mock import patch
    from tools.rehearse import Sandbox
    from bot import crm,store
    async def run():
        with Sandbox():
            cid="ar:exact-fresh"
            d=store.load_doc(cid)
            async def recover(*args):
                fresh=store.load_doc(cid)
                fresh["crm"]={"verified_binding":{"lead_id":321}}
                store.save_doc(cid,fresh)
            def ensure(snap,doc):
                assert doc["crm"]["verified_binding"]["lead_id"]==321
                return snap
            with patch.object(crm,"recover_autoru_binding",side_effect=recover),patch.object(crm,"ensure_lead",side_effect=ensure):
                await crm.ensure_lead_async({"chat_id":cid,"channel":"Авто.ру"},d)
    asyncio.run(run())


def test_nov13_cme_availability_identity_and_staleness():
    from unittest.mock import patch
    from datetime import datetime, timezone, timedelta
    from bot import avito_match as am
    vin = 'WMW71DH0502S37012'
    stock = '## Mini Hatch 2022\n- VIN: '+vin+'\n- Марка: Mini\n- Пробег: 42 355 км\n- Цена в объявлении: 3 800 000 руб.\n- Комплектация: John Cooper Works JCW\n'
    src = {'title':'MINI John Cooper Works 2.0 AT, 2022, 42 355 км','price':'3 800 000 ₽','cme_id':'CME_83667789'}
    now = datetime.now(timezone.utc)
    row = {'vin':vin,'stock_state':'in','sale_status':'onsale'}
    snap = {'checked_at':now.isoformat(),'vehicles':{'83667789':row}}
    with patch.object(am,'_cme_snapshot',return_value=snap):
        assert am.match_listing(src,stock=stock)['VIN']==vin
        assert am.availability_evidence(src,stock=stock)
        assert not am.match_listing(dict(src,cme_id='CME_999'),stock=stock)
        assert not am.match_listing(dict(src,vin='WMWXR910002P45520'),stock=stock)
        assert not am.match_listing(src,stock=stock+stock)
        assert not am.availability_evidence(src,stock=stock.replace('3 800 000',''))
        focus=am.focus_block(src['title'],listing=src,stock=stock)
        assert 'Наличие проверено' in focus and 'Актуальное наличие не подтверждено' not in focus
    for fields in ({'stock_state':'out'},{'sale_status':'sold'},{'stock_state':''},{'sale_status':''}):
        bad=dict(snap,vehicles={'83667789':dict(row,**fields)})
        with patch.object(am,'_cme_snapshot',return_value=bad):
            assert not am.availability_evidence(src,stock=stock)
    for stamp in ((now-timedelta(hours=2)).isoformat(),(now+timedelta(hours=2)).isoformat(),'bad',now.replace(tzinfo=None).isoformat()):
        with patch.object(am,'_cme_snapshot',return_value=dict(snap,checked_at=stamp)):
            assert not am.availability_evidence(src,stock=stock)
    with patch.object(am,'_cme_snapshot',return_value={}):
        assert not am.match_listing(src,stock=stock)
        focus=am.focus_block(src['title'],listing=src,stock=stock)
        assert '[[УТОЧНЕНИЕ]]' in focus and 'по одному объявлению' not in focus


def test_nov17_leasing_status_never_quotes_report():
    import asyncio
    from unittest.mock import patch, AsyncMock
    from tools.rehearse import replay
    from bot import avito_match as am, llm
    doc={'messages':[], 'avito':{'title':'Hongqi H5 2023'}}
    questions=['Она сейчас в лизинге?', 'Здравствуйте, по лизингу дадите ответ?',
               'Лизинг закрыт?', 'Раньше была в лизинге?', 'В отчёте лизинг до 2029 года, почему?']
    for question in questions:
        answer=am.leasing_status_answer(doc,question)
        assert '[[УТОЧНЕНИЕ]]' in answer and '2029' not in answer and 'подтвержден' not in answer
    for question in ['Можно купить в лизинг?', 'Оформляете лизинг?', 'В лизинг?', 'Лизинг или кредит?', 'Какая цена?']:
        assert not am.leasing_status_answer(doc,question),question
    with patch.object(am,'match_listing',return_value={'Статус лизинга':'закрыт'}):
        assert am.leasing_status_answer(doc,'Она сейчас в лизинге?')=='Лизинг закрыт.'
        assert '[[УТОЧНЕНИЕ]]' in am.leasing_status_answer(doc,'Она раньше была в лизинге?')
    async def run():
        with patch.object(llm,'reply',AsyncMock(side_effect=AssertionError('LLM must not invent legal status'))):
            result=await replay(doc,'Она сейчас в лизинге?')
        assert result['capture']==1 and not result['paused']
        assert 'коллеги' in ' '.join(result['sent'])
    asyncio.run(run())


def test_nov17_pending_clarification_blocks_nudge():
    import asyncio
    from unittest.mock import patch, AsyncMock, Mock
    from tools.rehearse import Sandbox
    from bot import main,store
    async def run():
        with Sandbox():
            cid='av:lease-pending'; channel=Mock();channel.send=AsyncMock()
            store.save_doc(cid,{'messages':[{'role':'assistant','content':'Уточню'}],
                               'nudge':{'waiting':True},'crm':{'clarification_pending':{'question':'Она сейчас в лизинге?'}}})
            with patch.object(main,'_nudge_channel',return_value=channel),patch.object(main.nudge,'ready_to_send',return_value=1):
                await main.send_nudge(cid)
            channel.send.assert_not_awaited()
    asyncio.run(run())


def test_nov17_manager_button_is_not_resolution():
    import asyncio
    from unittest.mock import patch, AsyncMock, Mock
    from tools.rehearse import Sandbox
    from bot import main,store
    async def run():
        with Sandbox():
            cid='av:lease-picked'; channel=Mock();channel.send=AsyncMock()
            store.save_doc(cid,{'messages':[{'role':'assistant','content':'Уточню'}],
                               'nudge':{'waiting':True},'crm':{'alert':{'active':False,'reason':'handoff','picked':'button'}}})
            with patch.object(main,'_nudge_channel',return_value=channel),patch.object(main.nudge,'ready_to_send',return_value=1):
                await main.send_nudge(cid)
            channel.send.assert_not_awaited()
    asyncio.run(run())


def test_nov17_leasing_purchase_and_other_topic_regression():
    from bot.avito_match import leasing_status_answer
    doc={'crm':{'clarification_pending':{'question':'Она сейчас в лизинге?'}}}
    for q in ['Сейчас можно купить в лизинг?', 'Лизинг возможен?', 'Можно в лизинг?',
              'Ответьте, какой пробег?', 'Есть ответ по пробегу?', 'Выяснили сколько владельцев?',
              'Скажите по цене, есть НДС?']:
        assert leasing_status_answer(doc,q)=='',q
    for q in ['Есть ответ?', 'Уточнили?', 'Здравствуйте, по лизингу дадите ответ?', 'Она сейчас в лизинге?']:
        assert '[[УТОЧНЕНИЕ]]' in leasing_status_answer(doc,q),q


def test_nov17_clarification_lifecycle():
    from unittest.mock import patch
    from tools.rehearse import Sandbox
    from bot import crm,store
    with Sandbox():
        cid='av:clarification-lifecycle'
        def initial():
            store.save_doc(cid,{'messages':[], 'crm':{
                'clarification_pending':{'question':'Она сейчас в лизинге?','at':'1970-01-01T00:01:40+00:00'},
                'alert':{'reason':'handoff','active':False,'picked':'button','snap':{'ask':'Она сейчас в лизинге?'}}}})
        initial()
        crm.finish_clarification(cid,'Другой вопрос')
        assert store.load_doc(cid)['crm'].get('clarification_pending')
        crm.finish_clarification(cid,'Она сейчас в лизинге?')
        d=store.load_doc(cid)['crm']
        assert not d.get('clarification_pending') and d['alert']['clarification_resolved']
        assert d['clarification_completed']['source']=='verified_answer'
        initial()
        assert crm.on_foreign_out(cid,{'id':'human-1','direction':'out','created':123,
                                      'content':{'text':'Добрый день, лизинг закрыт'}})
        d=store.load_doc(cid)['crm']
        assert not d.get('clarification_pending') and d['alert']['picked']=='chat'
        assert d['clarification_completed']['source']=='human_takeover'
        assert store.is_paused(cid)  # human owns the chat; no automatic promotional resume


def test_nov17_failed_delivery_keeps_clarification():
    import asyncio
    from unittest.mock import patch, AsyncMock, Mock
    from tools.rehearse import Sandbox
    from bot import main,store
    async def run():
        with Sandbox():
            cid='av:clarification-failed-send'
            store.save_doc(cid,{'messages':[], 'avito':{'title':'Hongqi H5 2023'},
                               'crm':{'clarification_pending':{'question':'Она сейчас в лизинге?'}}})
            channel=Mock();channel.send=AsyncMock(side_effect=RuntimeError('delivery failed'));channel.typing=AsyncMock();channel.notify_owner=AsyncMock()
            with patch.object(main,'_generate',AsyncMock(return_value='Лизинг закрыт.')),patch.object(main.avito_match,'leasing_status_answer',return_value='Лизинг закрыт.'):
                try:await main._answer_locked(channel,cid,['Она сейчас в лизинге?'])
                except RuntimeError:pass
                else:raise AssertionError('expected delivery failure')
            assert store.load_doc(cid)['crm'].get('clarification_pending')
    asyncio.run(run())


def test_autoru_empty_catalog_cache():
    import asyncio
    from unittest.mock import AsyncMock, patch
    from bot.autoru import Autoru, AutoruError, OFFER_TTL

    async def run():
        api = Autoru()
        try:
            empty = {"pagination": {"total_offers_count": 0, "total_page_count": 0}}
            with patch.object(api, "_call", AsyncMock(return_value=empty)) as get:
                with patch("bot.autoru.time.time", return_value=1000):
                    assert await api.own_offers() == {}
                    assert await api.own_offers() == {}
                    assert get.await_count == 1
                with patch("bot.autoru.time.time", return_value=1000 + OFFER_TTL):
                    get.return_value = {"raw": "invalid response"}
                    try:
                        await api.own_offers()
                    except AutoruError:
                        pass
                    else:
                        raise AssertionError("malformed catalog treated as empty")
                    get.return_value = {"offers": [{"id": "123"}], "pagination": {"total_page_count": 1}}
                    assert "123" in await api.own_offers()
        finally:
            await api.close()
    asyncio.run(run())


def test_autoru_known_chat_after_delisting():
    import asyncio
    import httpx
    from unittest.mock import AsyncMock, Mock, patch
    from tools.rehearse import Sandbox
    from bot import autoru_loop as ar, crm, store

    def room(cid, oid, mid, when):
        return {"room_type": "ROOM_TYPE_OFFER", "id": cid, "me": "seller",
                "subject": {"offer": {"source": {"id": oid}}},
                "last_message": {"id": mid, "created": when, "author": "buyer",
                                 "payload": {"content_type": "TEXT_PLAIN", "value": "Вопрос по машине"}}}

    async def run():
        known = room("known", "123-a", "previously-skipped", 100)
        wrong = room("wrong", "456-b", "foreign", 101)
        new = room("new", "789-c", "unverified", 101)
        rooms = [known, wrong, new]
        with Sandbox(), patch.object(crm, "capture_if_urgent", AsyncMock(return_value="")):
            for row in (known, wrong):
                cid = row["id"]
                store.save_doc("ar:" + cid, {"autoru": {"chat_id": cid, "item_id": "123-a", "vin": "known-vin"}})
            ar.save_state({"cursor": {"known": 100}, "cursor_ids": {"known": ["older-second"]},
                           "allow": ["known", "wrong"], "foreign": ["123-a"]})
            api = Mock(rooms=AsyncMock(return_value=rooms), own_offers=AsyncMock(return_value={}),
                       messages=AsyncMock(return_value=[known["last_message"]]))
            schedule = Mock()
            channel = Mock(notify_owner=AsyncMock())
            pending = {}
            await ar.poll_once(api, channel, schedule, pending)
            assert not pending and not schedule.called
            assert ar.load_state()["cursor"] == {"known": 100}
            known["last_message"] = room("known", "123-a", "fresh", 102)["last_message"]
            api.messages.return_value = [known["last_message"]]
            api.own_offers.side_effect = httpx.ReadTimeout("offline")
            await ar.poll_once(api, channel, schedule, pending)
            assert pending == {"ar:known": ["Вопрос по машине"]}
            assert ar.load_state()["cursor"] == {"known": 102}
            doc = store.load_doc("ar:known")
            assert doc["autoru"]["vin"] == "known-vin" and not doc["autoru"]["checked_at"]
            await ar.poll_once(api, channel, schedule, pending)
            assert schedule.call_count == 1 and api.own_offers.await_count == 2
            assert api.rooms.await_count == 3
            assert all(call.args[0] == "known" for call in api.messages.await_args_list)
    asyncio.run(run())


def test_autoru_latest_messages_requests_tail():
    import asyncio
    from unittest.mock import AsyncMock
    from bot.autoru import Autoru

    async def run():
        api = Autoru()
        api._use_cabinet = lambda: True
        api._cabinet = AsyncMock(return_value={"messages": [{"id": "last"}]})
        try:
            assert await api.messages("room", count=10, latest=True) == [{"id": "last"}]
            api._cabinet.assert_awaited_once_with("chat/chatMessages", {"room_id": "room", "count": 10, "asc": False})
            await api.messages("room")
            assert api._cabinet.await_args.args[1]["asc"] is True
        finally:
            await api.close()
    asyncio.run(run())
