// Shared matching logic. Loads as a content/background script (attaches to
// globalThis) AND as a Node module for the test harness.
(function (root) {
  // EuroBonus covers Sweden, Norway and Denmark on LoyaltyKey's API today.
  const COUNTRY_LOCALE = { SE: "sv-SE", NO: "nb-NO", DK: "da-DK" };

  const CURRENCY = { SE: "SEK", NO: "NOK", DK: "DKK" };
  function formatOfferPoints(detail, country) {
    if (!detail) return "";
    const points = Number(detail.points);
    if (!Number.isFinite(points) || points <= 0) return "";
    if (detail.commissionType === "fixed") return `${points} pts`;
    if (detail.commissionType === "percent" && CURRENCY[country]) return `${points} pts / 100 ${CURRENCY[country]}`;
    return "";
  }
  function countShopIds(index) {
    const ids = new Set();
    for (const entries of Object.values(index || {})) {
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) if (entry && entry.id != null) ids.add(String(entry.id));
    }
    return ids.size;
  }
  function portalLink(raw, portalHome) {
    try {
      const url = new URL(raw);
      if (url.protocol !== "https:") throw new Error("not https");
      const home = new URL(portalHome);
      const generic = url.origin === home.origin && (url.pathname === "/" || url.pathname === "");
      return {href:url.href, generic};
    } catch { return {href:portalHome, generic:true}; }
  }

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

  // LoyaltyKey shop-map keys look like "adlibris.com" or, occasionally,
  // "brand.com/se" (a path-scoped sub-brand). Split into { domain, path }.
  function parseShopKey(key) {
    const trimmed = String(key).trim().toLowerCase()
      .replace(/^https?:\/\//, "").replace(/\/+$/, "");
    if (!trimmed) return null;
    const slash = trimmed.indexOf("/");
    const rawHost = slash === -1 ? trimmed : trimmed.slice(0, slash);
    const path = slash === -1 ? "" : trimmed.slice(slash); // keeps leading "/"
    const domain = rawHost.replace(/^www\./, "");
    return domain ? { domain, path } : null;
  }

  // Turn one country's raw { key: shopId } response into
  // { domain: [{ id, path, country }] }, tagged with the country it came from
  // (a shop's id/detail/tracked-link is specific to the catalog it's in).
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

  // Combine several per-country indices (as built by buildIndex) into one.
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

  // Match current host (+ path) against the index. Handles www and subdomains
  // (store.nike.com -> nike.com) and path-scoped entries. When a domain is a
  // partner in more than one country's catalog, prefers preferredCountry (the
  // visitor's active country) but falls back to whichever is available so the
  // widget still shows for shops only listed elsewhere.
  // Returns { id, domain, country } or null.
  function matchPartner(host, path, index, preferredCountry, homeOnly = false) {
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
      const hit = pickFrom(homeOnly ? (index[c] || []).filter(e => e.country === preferredCountry) : index[c]);
      if (hit) return { id: hit.id, domain: c, country: hit.country };
    }
    return null;
  }

  // Shops SAS runs OUTSIDE LoyaltyKey's browser-extension API — e.g. Amazon,
  // which SAS runs through Amazon Associates (landing URLs carry a
  // `tag=sasonlinesh…` Amazon tag, not a network click-id). These never appear
  // in the fetched index, so they're hardcoded here to still get flagged.
  // `url` is the SAS portal shop page (the tracked entry point to click through
  // from); there's no points figure because the API gives us none for these.
  // Kept deliberately small and easy to drop if SAS's Amazon deal changes.
  const EXTRA_PARTNERS = {
    "amazon.se": {
      country: "SE",
      name: "Amazon",
      url: "https://onlineshopping.flysas.com/sv-SE/butiker/amazon/018ead91-a62a-71c0-b877-9faf0d120af4",
    },
  };

  // Match a host against EXTRA_PARTNERS (www + subdomain aware, like
  // matchPartner). Returns { domain, name, url } or null.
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

  // Did we arrive via SAS's Amazon Associates link? SAS's Amazon tag is
  // `sasonlinesh…` (e.g. sasonlinesh0f-21) — a reliable, SAS-specific signal on
  // the landing URL, since no other site would carry that tag.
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

  // Best-guess home country from the browser's language setting. Falls back
  // to SE (the largest catalog) when the language doesn't map to a supported
  // market; users can always override via the popup.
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

  const api = {
    COUNTRY_LOCALE,
    formatOfferPoints,
    countShopIds,
    portalLink,
    EXTRA_PARTNERS,
    normalizeHost,
    parseShopKey,
    buildIndex,
    mergeIndices,
    matchPartner,
    matchExtraPartner,
    cameViaSasAmazonTag,
    detectCountry,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof globalThis !== "undefined" ? globalThis : this);
