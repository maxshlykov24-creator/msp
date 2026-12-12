(function () {
  var LIVE = __CT_LIVE__;
  var IDENTITY = __CT_IDENTITY__;
  var COUNTER = __CT_COUNTER__;
  var API = "__CT_API__";
  var ORIGINAL = "__CT_ORIGINAL__";
  if (navigator.webdriver) return;

  function readCookie(name) {
    var parts = document.cookie ? document.cookie.split("; ") : [];
    for (var i = 0; i < parts.length; i++) {
      var eq = parts[i].indexOf("=");
      if (eq === -1) continue;
      if (parts[i].slice(0, eq) === name) {
        return decodeURIComponent(parts[i].slice(eq + 1));
      }
    }
    return "";
  }

  function setCookie(name, value) {
    document.cookie = name + "=" + encodeURIComponent(value) + "; path=/; domain=.mansband.ru; SameSite=Lax";
  }

  var params = new URLSearchParams(location.search);
  if (params.get("ct") === "1") setCookie("ct_test", "1");
  if (params.get("ct") === "0") {
    document.cookie = "ct_test=; path=/; domain=.mansband.ru; max-age=0";
  }
  var test = readCookie("ct_test") === "1";
  if (!LIVE && !test) return;

  var visitId = parseInt(readCookie("ct_visit"), 10);
  if (!visitId) visitId = null;
  var shown = ORIGINAL;
  var current = null;
  var watching = false;
  var leaseUntil = 0;
  var leaseTimer = null;
  var failures = 0;
  var retryTimer = null;
  var identityPending = false;
  var identityGeneration = 0;
  var identitySent = {};
  var identityRetry = null;
  var identityAttempts = 0;
  var identityTimeout = null;
  var identityRequest = 0;
  function captureIdentity() {
    if (!IDENTITY || !visitId || identityPending || identityAttempts >= 4) return;
    var requestedVisit = visitId, generation = identityGeneration;
    identityAttempts++;
    function retry() {
      if (generation !== identityGeneration || identityRetry || identityAttempts >= 4) return;
      identityRetry = setTimeout(function () { identityRetry = null; captureIdentity(); }, 3000);
    }
    if (typeof window.ym !== "function" || !COUNTER) { retry(); return; }
    identityPending = true;
    var request = ++identityRequest;
    function release() {
      if (request !== identityRequest || generation !== identityGeneration) return false;
      clearTimeout(identityTimeout);
      identityRequest++;
      identityPending = false;
      return true;
    }
    identityTimeout = setTimeout(function () { if (release()) retry(); }, 4000);
    try {
      window.ym(COUNTER, "getClientID", function (uid) {
        if (!release() || requestedVisit !== visitId) return;
        if (typeof uid !== "string" || !/^[0-9]{1,255}$/.test(uid) || /^0+$/.test(uid)) { retry(); return; }
        if (identitySent[requestedVisit] === uid) return;
        post("/ct/session", {visit_id: requestedVisit, identity_only: true, ym_uid: uid}).then(function () {
          identitySent[requestedVisit] = uid;
        }).catch(retry);
      });
    } catch (e) { if (release()) retry(); }
  }

  function last10(value) {
    var digits = String(value || "").replace(/\D/g, "");
    return digits.length >= 10 ? digits.slice(-10) : "";
  }

  function pageUtm(search) {
    var q = new URLSearchParams(search === undefined ? location.search : search);
    var keys = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "yclid"];
    var out = {};
    for (var i = 0; i < keys.length; i++) {
      var val = q.get(keys[i]);
      if (val) out[keys[i]] = val;
    }
    return out;
  }

  // Keep the landing through a fast internal navigation before the first session response.
  var landingKey = "mansband_ct_landing";
  var landing = {url: location.href, referrer: document.referrer || "", at: Date.now()};
  try {
    var stored = JSON.parse(window.sessionStorage.getItem(landingKey) || "null");
    var internal = document.referrer && new URL(document.referrer).origin === location.origin;
    if (internal && stored && stored.at <= Date.now() && Date.now() - stored.at < 1800000 &&
        new URL(stored.url).origin === location.origin && !Object.keys(pageUtm()).length) {
      landing = stored;
    }
    window.sessionStorage.setItem(landingKey, JSON.stringify(landing));
  } catch (e) {}

  function groupPattern(source) {
    var groups = [source.slice(0, 3), source.slice(3, 6), source.slice(6, 8), source.slice(8, 10)];
    var sep = "[\\s\\-\\(\\)\\.]*";
    return new RegExp("(?:\\+7|8)?" + sep + groups.join(sep), "g");
  }

  function forbidden(node) {
    var el = node.parentElement;
    if (!el) return false;
    if (el.closest("script, style, input, textarea")) return true;
    var link = el.closest("a");
    if (!link) return false;
    var href = link.getAttribute("href") || "";
    return /wa\.me|whatsapp|t\.me/i.test(href);
  }

  function replaceTexts(source, display) {
    if (!source || source.length !== 10 || !document.body) return;
    var re = groupPattern(source);
    var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
    var node;
    while ((node = walker.nextNode())) {
      if (!node.nodeValue || forbidden(node)) continue;
      re.lastIndex = 0;
      if (!re.test(node.nodeValue)) continue;
      re.lastIndex = 0;
      var next = node.nodeValue.replace(re, function (match) {
        return match === display ? match : display;
      });
      if (next !== node.nodeValue) node.nodeValue = next;
    }
  }

  function replaceHrefs(source, e164) {
    var links = document.querySelectorAll('a[href]');
    for (var i = 0; i < links.length; i++) {
      var href = links[i].getAttribute("href") || "";
      if (/wa\.me|whatsapp|t\.me/i.test(href)) continue;
      if (/^tel:/i.test(href)) {
        if (last10(href) !== source) continue;
      } else {
        // The live footer links its phone text to the home page. Repair only
        // this exact phone label on a local placeholder, never external links.
        if (last10(links[i].textContent) !== source) continue;
        try {
          var url = new URL(href, location.href);
          if (url.origin !== location.origin || (url.pathname !== "/" && href !== "#")) continue;
        } catch (e) { continue; }
      }
      links[i].setAttribute("href", "tel:" + e164);
    }
  }

  function replacePhones(e164, display) {
    var target = last10(e164);
    var sources = [];
    if (ORIGINAL) sources.push(ORIGINAL);
    if (shown && shown !== target && sources.indexOf(shown) === -1) sources.push(shown);
    for (var i = 0; i < sources.length; i++) {
      replaceHrefs(sources[i], e164);
      replaceTexts(sources[i], display);
    }
    shown = target;
  }

  function restoreExpiredNumber() {
    if (!current || current.mode !== "pool" || Date.now() < leaseUntil) return;
    var label = "+7 " + ORIGINAL.slice(0, 3) + " " + ORIGINAL.slice(3, 6) + "-" + ORIGINAL.slice(6, 8) + "-" + ORIGINAL.slice(8);
    current = {mode: "fallback", number: "+7" + ORIGINAL, display: label};
    replacePhones(current.number, label);
  }

  function watch() {
    if (watching || !document.body || !current) return;
    watching = true;
    var timer = null;
    var obs = new MutationObserver(function () {
      if (timer) return;
      timer = setTimeout(function () {
        timer = null;
        if (current && current.number && current.display) {
          replacePhones(current.number, current.display);
        }
      }, 100);
    });
    obs.observe(document.body, { childList: true, subtree: true, characterData: true });
  }

  function apply(data) {
    if (!data || data.mode === "off") return;
    if (data.visit_id) {
      if (visitId !== data.visit_id) {
        identityGeneration++; identityAttempts = 0; identityPending = false;
        clearTimeout(identityTimeout); clearTimeout(identityRetry); identityRetry = null;
      }
      visitId = data.visit_id;
      setCookie("ct_visit", String(data.visit_id));
      setCookie("roistat_visit", String(data.visit_id));
      var landingTags = pageUtm();
      try { landingTags = pageUtm(new URL(landing.url).search); } catch (e) {}
      window.ctVisit = { visit_id: data.visit_id, utm: landingTags };
      try {
        var pending = JSON.parse(window.sessionStorage.getItem(landingKey) || "null");
        if (pending && pending.at === landing.at && pending.url === landing.url) window.sessionStorage.removeItem(landingKey);
      } catch (e) {}
    }
    if (data.number && data.display) {
      current = data;
      // Leave room for response transit and timer throttling in mobile browsers.
      leaseUntil = Date.now() + Math.max(0, (data.lease_seconds || 0) - 10) * 1000;
      clearTimeout(leaseTimer);
      if (data.mode === "pool") leaseTimer = setTimeout(restoreExpiredNumber, Math.max(0, leaseUntil - Date.now()));
      replacePhones(data.number, data.display);
      watch();
    }
    captureIdentity();
  }

  function post(path, body) {
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, 3500);
    return fetch(API + path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: ctrl.signal,
      credentials: "omit"
    }).then(function (r) {
      if (!r.ok) throw new Error("ct");
      return r.json();
    }).then(function (data) {
      clearTimeout(timer);
      return data;
    }, function (err) {
      clearTimeout(timer);
      throw err;
    });
  }

  var activated = false;
  var inFlight = null;
  function requestNumber(callIntent) {
    activated = true;
    if (inFlight) {
      if (callIntent === true) return inFlight.then(function (data) {
        if (data && data.mode === "pool" && leaseUntil > Date.now() + 15000) return data;
        return requestNumber(true);
      });
      return inFlight;
    }
    var body = {
      visit_id: visitId,
      url: landing.url,
      referrer: landing.referrer,
      ym_uid: readCookie("_ym_uid") || null,
      test: !LIVE && test,
      call_intent: callIntent === true
    };
    inFlight = post("/ct/session", body).then(function (data) {
      failures = 0;
      apply(data);
      return data;
    }).catch(function () {
      restoreExpiredNumber();
      failures++;
      if (failures <= 3 && !retryTimer) {
        retryTimer = setTimeout(function () {
          retryTimer = null;
          if (document.visibilityState === "visible") requestNumber();
        }, failures * 1500);
      }
      return null;
    }).then(function (data) { inFlight = null; return data; });
    return inFlight;
  }

  // A rapid mobile tap can precede the first response, or resume an expired tab.
  // Refresh before dialing; if the server is unavailable, preserve the call via the base number.
  var dialing = false;
  document.addEventListener("click", function (event) {
    if (location.hostname !== "mansband.ru" && location.hostname !== "www.mansband.ru") return;
    var link = event.target && event.target.closest ? event.target.closest('a[href^="tel:"]') : null;
    if (!link || event.defaultPrevented) return;
    var target = last10(link.getAttribute("href"));
    if (target !== ORIGINAL && target !== shown) return;
    if (current && current.mode === "pool" && leaseUntil > Date.now() + 15000) return;
    event.preventDefault();
    if (dialing) return;
    dialing = true;
    var deadline = new Promise(function (resolve) { setTimeout(function () { resolve(null); }, 5000); });
    Promise.race([requestNumber(true), deadline]).then(function (data) {
      var number = data && data.number;
      if (!number && current && current.mode === "pool" && leaseUntil > Date.now()) number = current.number;
      location.href = "tel:" + (number || "+7" + ORIGINAL);
      dialing = false;
    });
  }, true);

  if (location.hostname === "zamer.mansband.ru" && window.fetch) {
    var origFetch = window.fetch;
    window.fetch = function (input, init) {
      try {
        init = init ? Object.assign({}, init) : {};
        if ((init.method || "GET").toUpperCase() === "POST" && typeof init.body === "string" && window.ctVisit) {
          var data = JSON.parse(init.body);
          if (data && typeof data === "object" && !Array.isArray(data)) {
            if (window.ctVisit.visit_id && !data.roistatVisitId) {
              data.roistatVisitId = String(window.ctVisit.visit_id);
            }
            var utm = window.ctVisit.utm || {};
            Object.keys(utm).forEach(function (key) {
              if (utm[key] && !data[key]) data[key] = utm[key];
            });
            init.body = JSON.stringify(data);
          }
        }
      } catch (e) {}
      return origFetch.call(this, input, init);
    };
  }

  var events = ["scroll", "pointerdown", "touchstart", "keydown", "mousemove"];
  function repairInitialLinks() { replaceHrefs(ORIGINAL, "+7" + ORIGINAL); }
  if (document.body) repairInitialLinks();
  else document.addEventListener("DOMContentLoaded", repairInitialLinks);
  function start() {
    events.forEach(function (ev) { window.removeEventListener(ev, start); });
    requestNumber();
  }
  if (location.hostname === "zamer.mansband.ru") {
    requestNumber();
  } else {
    events.forEach(function (ev) {
      window.addEventListener(ev, start, { passive: true, once: true });
    });
  }

  document.addEventListener("visibilitychange", function () {
    restoreExpiredNumber();
    if (activated && document.visibilityState === "visible") requestNumber();
  });

  setInterval(function () {
    if (!activated || document.visibilityState !== "visible") return;
    requestNumber();
  }, 60000);
})();
