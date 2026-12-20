// ==UserScript==
// @name         Bonusradar
// @namespace    https://github.com/Godhet/bonusradar
// @version      0.4.2
// @description  Flags SAS EuroBonus partner shops in Sweden, Norway and Denmark as you browse, with a link to shop via the portal so you actually earn points.
// @author       Marcus Palmqvist
// @match        http://*/*
// @match        https://*/*
// @grant        GM.setValue
// @grant        GM.getValue
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_registerMenuCommand
// @run-at       document-idle
// @homepageURL  https://github.com/Godhet/bonusradar
// @updateURL    https://raw.githubusercontent.com/Godhet/bonusradar/main/userscript/bonusradar.user.js
// @downloadURL  https://raw.githubusercontent.com/Godhet/bonusradar/main/userscript/bonusradar.user.js
// @license      MIT
// ==/UserScript==

// Userscript build for browsers without extension support (e.g. iOS Safari via
// the "Userscripts" app). Same matching logic as the Firefox extension
// (lib/match.js), but copied in directly rather than loaded via @require —
// some userscript managers' sandboxed contexts don't reliably fetch remote
// @require scripts, which fails silently (no console visible on iOS) and
// looks exactly like "the script just does nothing". Keeping this
// self-contained removes that whole failure class. If you change the
// matching logic in lib/match.js, mirror the change here too.
//
// Storage: the iOS "Userscripts" app only implements the modern GM.setValue/
// GM.getValue (dot-namespace, Promise-based) — it does NOT provide the
// legacy GM_setValue/GM_getValue globals some desktop managers use. Calling
// an ungranted global throws a ReferenceError that silently kills the whole
// script on iOS (no console there to see it). storeGet/storeSet below try
// GM.* first and fall back to GM_* for managers that only offer the old
// names, same trick BonusVarsler's own build uses.
//
// GM_registerMenuCommand isn't in the Userscripts app's supported API at
// all, so the country picker lives in the page (a small control on the
// banner) instead of a manager menu — that works everywhere.

(function () {
  "use strict";

  // ---- Matching logic (mirrors lib/match.js) ----

  const COUNTRY_LOCALE = { SE: "sv-SE", NO: "nb-NO", DK: "da-DK" };

  function normalizeHost(input) {
    if (!input) return null;
    try {
      const s = String(input);
      const url = new URL(s.startsWith("http") ? s : "https://" + s);
      return url.hostname.replace(/^www\./, "").toLowerCase();
    } catch {
      return String(input).replace(/^www\./, "").toLowerCase() || null;
    }
  }

  function parseShopKey(key) {
    const trimmed = String(key).trim().toLowerCase()
      .replace(/^https?:\/\//, "").replace(/\/+$/, "");
    if (!trimmed) return null;
    const slash = trimmed.indexOf("/");
    const rawHost = slash === -1 ? trimmed : trimmed.slice(0, slash);
    const path = slash === -1 ? "" : trimmed.slice(slash);
    const domain = rawHost.replace(/^www\./, "");
    return domain ? { domain, path } : null;
  }

  function buildIndex(rawMap, country) {
    const index = {};
    for (const key in rawMap) {
      const parsed = parseShopKey(key);
      if (!parsed) continue;
      (index[parsed.domain] = index[parsed.domain] || []).push({
        id: rawMap[key],
        path: parsed.path,
        country: country || null,
      });
    }
    return index;
  }

  function mergeIndices(...indices) {
    const merged = {};
    for (const idx of indices) {
      if (!idx) continue;
      for (const domain in idx) {
        merged[domain] = (merged[domain] || []).concat(idx[domain]);
      }
    }
    return merged;
  }

  function matchPartner(host, path, index, preferredCountry) {
    const h = normalizeHost(host);
    if (!h || !index) return null;

    const candidates = [h];
    const parts = h.split(".");
    for (let i = 1; i < parts.length - 1; i++) {
      candidates.push(parts.slice(i).join("."));
    }

    const p = (path || "/").toLowerCase();

    const pickFrom = (entries) => {
      if (!entries || !entries.length) return null;
      const scoped = entries.filter((e) => e.path && p.startsWith(e.path));
      const pool = scoped.length ? scoped : entries.filter((e) => !e.path);
      if (!pool.length) return null;
      if (preferredCountry) {
        const preferred = pool.find((e) => e.country === preferredCountry);
        if (preferred) return preferred;
      }
      return pool[0];
    };

    for (const c of candidates) {
      const hit = pickFrom(index[c]);
      if (hit) return { id: hit.id, domain: c, country: hit.country };
    }
    return null;
  }

  // Shops SAS runs OUTSIDE LoyaltyKey's API (Amazon, via Amazon Associates) —
  // never in the fetched index, so hardcoded here. `url` is the portal shop
  // page (the tracked entry point); no points, the API gives us none.
  const EXTRA_PARTNERS = {
    "amazon.se": {
      name: "Amazon",
      url: "https://onlineshopping.flysas.com/sv-SE/butiker/amazon/018ead91-a62a-71c0-b877-9faf0d120af4",
    },
  };

  function matchExtraPartner(host) {
    const h = normalizeHost(host);
    if (!h) return null;
    const candidates = [h];
    const parts = h.split(".");
    for (let i = 1; i < parts.length - 1; i++) {
      candidates.push(parts.slice(i).join("."));
    }
    for (const c of candidates) {
      if (EXTRA_PARTNERS[c]) return { domain: c, ...EXTRA_PARTNERS[c] };
    }
    return null;
  }

  // SAS's Amazon Associates tag is a SAS-specific arrival hint on amazon.se.
  function cameViaSasAmazonTag(host, search) {
    const h = normalizeHost(host);
    if (!h || (h !== "amazon.se" && !h.endsWith(".amazon.se"))) return false;
    try {
      const tag = (new URLSearchParams(search || "").get("tag") || "").toLowerCase();
      return tag.startsWith("sasonlinesh");
    } catch {
      return false;
    }
  }

  function detectCountry() {
    try {
      const lang = (
        (typeof navigator !== "undefined" &&
          (navigator.language || (navigator.languages && navigator.languages[0]))) ||
        ""
      ).toLowerCase();
      if (lang.startsWith("da")) return "DK";
      if (lang.startsWith("nb") || lang.startsWith("nn") || lang.startsWith("no")) return "NO";
      if (lang.startsWith("sv")) return "SE";
    } catch {}
    return "SE";
  }

  // ---- Storage (works across GM.* and GM_* dialects — see header note) ----

  async function storeGet(key, def) {
    try {
      if (typeof GM !== "undefined" && GM.getValue) return await GM.getValue(key, def);
      if (typeof GM_getValue === "function") return await GM_getValue(key, def);
    } catch (_) {}
    return def;
  }

  async function storeSet(key, value) {
    try {
      if (typeof GM !== "undefined" && GM.setValue) return await GM.setValue(key, value);
      if (typeof GM_setValue === "function") return await GM_setValue(key, value);
    } catch (_) {}
  }

  // ---- Config ----

  const API_BASE = "https://onlineshopping.loyaltykey.com/api/browser-extension/sas";
  const PORTAL_HOME = "https://onlineshopping.flysas.com/";
  const INDEX_TTL_MS = 24 * 60 * 60 * 1000;
  const DETAIL_TTL_MS = 24 * 60 * 60 * 1000;
  const ADBLOCK_TTL_MS = 24 * 60 * 60 * 1000;
  const BAIT_TIMEOUT_MS = 4000;
  // Same networks the Firefox extension bait-checks — see background.js for why.
  const AD_NETWORK_HOSTS = [
    "tradedoubler.com",
    "awin1.com",
    "dwin1.com",
    "adtraction.com",
    "partner-ads.com",
    "adservice.com",
  ];
  // Control host nothing would block; lets us tell "blocked" from "offline".
  const CONTROL_HOST = "onlineshopping.loyaltykey.com";
  const COUNTRY_NAMES = { SE: "Sweden", NO: "Norway", DK: "Denmark" };

  // ---- Shop list + index (mirrors background.js's refresh(), run inline) ----

  async function fetchShopList(locale) {
    try {
      const res = await fetch(`${API_BASE}/${locale}/shops`, { credentials: "omit" });
      if (!res.ok) return null;
      const map = await res.json();
      if (map && typeof map === "object" && Object.keys(map).length > 0) return map;
    } catch (_) {}
    return null;
  }

  async function ensureIndex() {
    const fetchedAt = (await storeGet("fetchedAt", 0)) || 0;
    let index = await storeGet("index", null);
    if (index && Date.now() - fetchedAt < INDEX_TTL_MS) return index;

    const counts = {};
    const perCountryIndex = [];
    for (const country of Object.keys(COUNTRY_LOCALE)) {
      const map = await fetchShopList(COUNTRY_LOCALE[country]);
      if (!map) continue;
      counts[country] = Object.keys(map).length;
      perCountryIndex.push(buildIndex(map, country));
    }

    if (perCountryIndex.length === 0) return index; // keep stale data over nothing

    index = mergeIndices(...perCountryIndex);
    await storeSet("index", index);
    await storeSet("counts", counts);
    await storeSet("fetchedAt", Date.now());
    return index;
  }

  async function getDetail(id, country) {
    const locale = COUNTRY_LOCALE[country] || COUNTRY_LOCALE.SE;
    const key = `detail:${country}:${id}`;
    const cached = await storeGet(key, null);
    if (cached && Date.now() - cached.at < DETAIL_TTL_MS) return cached.v;

    try {
      const res = await fetch(`${API_BASE}/${locale}/shops/${encodeURIComponent(id)}`, {
        credentials: "omit",
      });
      if (!res.ok) throw new Error("HTTP " + res.status);
      const json = await res.json();
      const d = json && json.data;
      if (!d) return null;
      const v = {
        name: d.name,
        points: Number(d.points) || 0,
        commissionType: d.commission_type,
        url: d.url,
      };
      await storeSet(key, { at: Date.now(), v });
      return v;
    } catch (_) {
      return null;
    }
  }

  // ---- Ad-blocker bait check (mirrors background.js's checkAdblock()) ----

  // Returns true if the request couldn't go out (blocked, unreachable, or timed
  // out) — a no-cors fetch can't distinguish those, so ensureAdblockStatus()
  // uses a control host + majority threshold rather than trusting one probe.
  async function probeBlocked(host) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), BAIT_TIMEOUT_MS);
    try {
      await fetch(`https://${host}/`, {
        mode: "no-cors",
        cache: "no-store",
        credentials: "omit",
        signal: controller.signal,
      });
      return false;
    } catch (_) {
      return true;
    } finally {
      clearTimeout(timer);
    }
  }

  async function ensureAdblockStatus() {
    const checkedAt = (await storeGet("adblockCheckedAt", 0)) || 0;
    if (Date.now() - checkedAt < ADBLOCK_TTL_MS) {
      return await storeGet("adblockActive", false);
    }
    // Can't reach a host nothing would block -> offline -> inconclusive; keep
    // the last known value rather than false-warning.
    if (await probeBlocked(CONTROL_HOST)) {
      return await storeGet("adblockActive", false);
    }
    const results = await Promise.all(AD_NETWORK_HOSTS.map(probeBlocked));
    const blocked = results.filter(Boolean).length;
    const adblockActive = blocked >= Math.ceil(AD_NETWORK_HOSTS.length / 2);
    await storeSet("adblockActive", adblockActive);
    await storeSet("adblockCheckedAt", Date.now());
    return adblockActive;
  }

  // ---- Arrival evidence ----

  // Only SAS-specific evidence supports an arrival indication. It never proves
  // that a cookie persisted or that a purchase will earn points.
  function arrivalStatus(host, search, referrer) {
    try {
      if (referrer) try {
        const ref = new URL(referrer);
        if (["https:", "http:"].includes(ref.protocol) &&
            ["onlineshopping.flysas.com", "onlineshopping.loyaltykey.com"].includes(ref.hostname.toLowerCase())) {
          return "sas";
        }
      } catch {}
      if (cameViaSasAmazonTag(host, search)) return "sas";
      const params = new Map();
      for (const [k, v] of new URLSearchParams(search)) params.set(k.toLowerCase(), v.toLowerCase());
      const campaign = (params.get("utm_campaign") || "").trim();
      if (/^onlineshopping\.flysas(?:\.com)?(?:\s*\((?:se|no|dk)\))?$/.test(campaign)) return "sas";
      const source = params.get("utm_source") || "";
      const medium = params.get("utm_medium") || "";
      const affiliate = medium.includes("affiliate") ||
        ["tradedoubler", "awin", "adtraction", "partnerads", "adservice"].includes(source) ||
        ["tduid", "affid", "awc", "at_gd"].some(key => params.has(key));
      return affiliate ? "unknown" : "available";
    } catch { return "available"; }
  }

  // ---- Country selection ----
  // Primary control is a small tappable label on the banner itself (works in
  // every userscript manager, including this app which has no menu-command
  // API at all). GM_registerMenuCommand is also registered opportunistically
  // for desktop managers that support it, as a bonus shortcut.

  async function getActiveCountry() {
    const override = await storeGet("country", "");
    return override || detectCountry();
  }

  async function promptForCountry() {
    const current = (await storeGet("country", "")) || "";
    const input = window.prompt(
      "Bonusradar home country.\nType SE, NO or DK — or leave blank for auto-detect.",
      current
    );
    if (input === null) return;
    const normalized = input.trim().toUpperCase();
    if (normalized && !COUNTRY_LOCALE[normalized]) {
      window.alert(`"${input}" isn't a supported country. Use SE, NO, DK, or leave blank.`);
      return;
    }
    await storeSet("country", normalized);
    window.location.reload();
  }

  function registerCountryMenu() {
    // Not supported by every manager (notably: not by the iOS Userscripts
    // app) — best-effort only, never the sole way to change country.
    try {
      if (typeof GM_registerMenuCommand === "function") {
        GM_registerMenuCommand("Bonusradar: change country", promptForCountry);
      }
    } catch (_) {}
  }

  // ---- Widget rendering: full-width top banner ----

  let chipEl = null;
  const landingUrl = location.href;
  let renderGeneration = 0;

  async function checkAndRender() {
    const generation = ++renderGeneration;
    const pageUrl = location.href;
    const currentHost = normalizeHost(location.hostname);
    if (!currentHost) return;

    // Always rebuild from scratch on every navigation. The tracked/not-tracked
    // status can genuinely differ between two pages on the same host (e.g. the
    // actual tracked landing page vs. hitting "back" to a plain URL with no
    // tracking params) — trusting a stale chip across navigation is exactly
    // what made the widget keep claiming "tracking active" with no evidence.
    if (chipEl) {
      chipEl.remove();
      chipEl = null;
    }

    const index = await ensureIndex();
    if (!index) return;

    const host = normalizeHost(location.hostname);
    const hidden = (await storeGet("hidden", [])) || [];
    if (host && hidden.includes(host)) return;

    const country = await getActiveCountry();
    const hit = matchPartner(location.hostname, location.pathname, index, country);
    // Fall back to the hardcoded partners SAS runs outside the API (Amazon).
    const extra = hit ? null : matchExtraPartner(location.hostname);
    if (!hit && !extra) return;

    const status = arrivalStatus(location.hostname, location.search,
      pageUrl === landingUrl ? document.referrer : "");
    const isSasArrival = status === "sas";

    // Enrichment (points + tracked URL) only exists for API shops; extra
    // partners aren't in the API, so no detail and no points.
    const detail = hit ? await getDetail(hit.id, hit.country) : null;
    const adblockActive = isSasArrival ? false : await ensureAdblockStatus();

    const name = (detail && detail.name) || (extra && extra.name) || (hit && hit.domain);
    const points =
      detail && detail.points
        ? detail.commissionType === "fixed"
          ? `${detail.points} pts`
          : `${detail.points} pts / 100 kr`
        : "";
    // Only accept an https clickthrough (API for shops, hardcoded portal URL
    // for extras); guards against a javascript:/data: URL ever reaching href.
    const rawUrl = (detail && detail.url) || (extra && extra.url) || "";
    const href = /^https:\/\//i.test(rawUrl) ? rawUrl : PORTAL_HOME;

    const bgColor = isSasArrival ? "#136e2b" : status === "unknown" ? "#805600" : "#2f6fed";
    const borderColor = isSasArrival ? "#1e9e3d" : status === "unknown" ? "#d5a12b" : "#6ea1f7";

    const chip = document.createElement("div");
    chip.id = "bonusradar-chip";
    Object.assign(chip.style, {
      position: "fixed", top: "0", left: "0", right: "0", zIndex: "2147483647",
      display: "flex", alignItems: "center", justifyContent: "center",
      gap: "8px", background: bgColor, color: "#fff", padding: "10px 44px",
      font: "14px/1.4 system-ui, -apple-system, sans-serif", textAlign: "center",
      boxShadow: "0 2px 12px rgba(0,0,0,.3)", borderBottom: `1px solid ${borderColor}`,
    });

    const statusEl = document.createElement("span");
    statusEl.textContent = status === "sas"
      ? `SAS arrival detected — points not guaranteed`
      : status === "unknown"
        ? `Affiliate source unknown — SAS not confirmed`
        : `Partner available — no current SAS arrival evidence`;
    Object.assign(statusEl.style, { color: "#fff", fontWeight: "600" });
    chip.append(statusEl);
    const link = document.createElement("a");
    link.href = href;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = `${name}${points ? ` · ${points}` : ""} — shop via EuroBonus portal`;
    Object.assign(link.style, { color: "#fff", textDecoration: "underline", fontWeight: "600" });
    chip.append(link);
    if (adblockActive) {
      const warn = document.createElement("span");
      warn.textContent = "⚠️";
      warn.title = "An ad blocker may interfere with affiliate tracking; arrival evidence does not guarantee points.";
      Object.assign(warn.style, { cursor: "help", fontSize: "12px" });
      chip.append(warn);
    }

    // Country control lives on the banner itself since GM_registerMenuCommand
    // isn't reliably available (notably: not in the iOS Userscripts app).
    const countryBtn = document.createElement("button");
    countryBtn.textContent = country;
    countryBtn.title = "Change Bonusradar home country";
    Object.assign(countryBtn.style, {
      position: "absolute", left: "12px", top: "50%", transform: "translateY(-50%)",
      background: "rgba(255,255,255,.18)", color: "#fff", border: "0",
      borderRadius: "5px", cursor: "pointer", font: "11px system-ui",
      padding: "3px 6px", lineHeight: "1",
    });
    countryBtn.addEventListener("click", promptForCountry);
    chip.append(countryBtn);

    const close = document.createElement("button");
    close.textContent = "✕";
    close.title = "Hide on this site";
    Object.assign(close.style, {
      position: "absolute", right: "12px", top: "50%", transform: "translateY(-50%)",
      background: "transparent", color: isSasArrival ? "#a3e4b6" : "#aab4ee", border: "0",
      cursor: "pointer", font: "16px system-ui", padding: "4px", lineHeight: "1",
    });
    close.addEventListener("click", async () => {
      const hiddenList = (await storeGet("hidden", [])) || [];
      if (!hiddenList.includes(host)) {
        await storeSet("hidden", [...hiddenList, host]);
      }
      chip.remove();
      chipEl = null;
    });
    chip.append(close);

    if (generation !== renderGeneration || pageUrl !== location.href) return;
    document.documentElement.appendChild(chip);
    chipEl = chip;
  }

  // ---- SPA navigation support (identical to content.js) ----

  let lastUrl = location.href;
  function onUrlChange() {
    if (lastUrl === location.href) return;
    lastUrl = location.href;
    checkAndRender();
  }
  window.addEventListener("popstate", onUrlChange);
  const _pushState = history.pushState;
  const _replaceState = history.replaceState;
  history.pushState = function () {
    _pushState.apply(this, arguments);
    requestAnimationFrame(onUrlChange);
  };
  history.replaceState = function () {
    _replaceState.apply(this, arguments);
    requestAnimationFrame(onUrlChange);
  };

  // ---- Init ----

  registerCountryMenu();
  checkAndRender();
})();
