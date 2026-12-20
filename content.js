// Bonusradar – Content Script
// Matches current page against cached partner index and renders a chip widget.
// Re-runs on SPA URL changes via popstate + pushState monkey-patch.

const PORTAL_HOME = "https://onlineshopping.flysas.com/";

// ---- Storage proxy helpers (content scripts cannot call storage.*) ----

function getStore(keys) {
  return browser.runtime.sendMessage({ type: "eb-storage-get", keys });
}

function setStore(data) {
  return browser.runtime.sendMessage({ type: "eb-storage-set", data });
}

// ---- Widget rendering ----

let chipEl = null;
const landingUrl = location.href;
let renderGeneration = 0;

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

async function getActiveCountry() {
  const store = await getStore(["country"]);
  return (store && store.country) || detectCountry();
}

async function checkAndRender() {
  const generation = ++renderGeneration;
  const pageUrl = location.href;
  const currentHost = normalizeHost(location.hostname);
  if (!currentHost) return;

  // Always rebuild from scratch on every navigation. The tracked/not-tracked
  // status can genuinely differ between two pages on the same host (e.g. the
  // actual tracked landing page vs. hitting "back" to a plain URL with no
  // tracking params) — trusting a stale chip across navigation is exactly
  // what caused the widget to keep claiming "tracking active" long after
  // there was any evidence for it.
  if (chipEl) {
    chipEl.remove();
    chipEl = null;
  }

  const store = (await getStore(["index", "hidden", "adblockActive", "marketSnapshots", "homeOnly"])) || {};

  const host = normalizeHost(location.hostname);
  if (host && store.hidden && store.hidden.includes(host)) return;

  const country = await getActiveCountry();
  const hit = matchPartner(location.hostname, location.pathname, store.index, country, !!store.homeOnly);
  // Fall back to the hardcoded list of partners SAS runs outside the API
  // (Amazon). null means this page is neither, so nothing to show.
  let extra = hit ? null : matchExtraPartner(location.hostname);
  if (extra && store.homeOnly && extra.country !== country) extra = null;
  if (!hit && !extra) return;

  const status = arrivalStatus(location.hostname, location.search,
    pageUrl === landingUrl ? document.referrer : "");
  const isSasArrival = status === "sas";

  // Enrichment (points + tracked clickthrough URL) only exists for API shops.
  // Extra partners aren't in the API, so they carry no detail and no points.
  let detail = null;
  if (hit) {
    try {
      detail = await browser.runtime.sendMessage({
        type: "eb-detail",
        id: hit.id,
        country: hit.country,
      });
    } catch (_) {}
  }

  const name = (detail && detail.name) || (extra && extra.name) || (hit && hit.domain);
  const market = hit ? hit.country : extra.country;
  const points = formatOfferPoints(detail, market);
  const rawUrl = (detail && detail.url) || (extra && extra.url) || "";
  const {href, generic} = portalLink(rawUrl, PORTAL_HOME);

  // Colour reflects current arrival evidence, not confirmed tracking.
  const bgColor = isSasArrival ? "#136e2b" : status === "unknown" ? "#805600" : "#2f6fed";
  const borderColor = isSasArrival ? "#1e9e3d" : status === "unknown" ? "#d5a12b" : "#6ea1f7";

  const chip = document.createElement("div");
  chip.id = "bonusradar-chip";
  Object.assign(chip.style, {
    position: "fixed", top: "12px", right: "12px", zIndex: "2147483647",
    display: "flex", alignItems: "center", gap: "8px",
    background: bgColor, color: "#fff", padding: "8px 10px 8px 12px",
    borderRadius: "10px", font: "13px/1.3 system-ui, -apple-system, sans-serif",
    boxShadow: "0 4px 16px rgba(0,0,0,.35)", border: `1px solid ${borderColor}`,
  });

  const statusEl = document.createElement("span");
  statusEl.textContent = status === "sas"
    ? `SAS arrival detected — points not guaranteed`
    : status === "unknown"
      ? `Affiliate source unknown — SAS not confirmed`
      : `Partner available — no current SAS arrival evidence`;
  Object.assign(statusEl.style, { color: "#fff", fontWeight: "600" });
  chip.append(statusEl);
  const snapshot = store.marketSnapshots && store.marketSnapshots[market || country];
  const catalogNote = document.createElement("span");
  catalogNote.textContent = !snapshot || !snapshot.fetchedAt ? `Catalog ${market || country}: unavailable`
    : `${market !== country && market ? `Using ${market} catalog; ` : ""}${snapshot.stale || Date.now() - snapshot.fetchedAt >= 86400000 ? `${market || country} catalog stale` : `${market || country} catalog`}`;
  chip.append(catalogNote);
  const link = document.createElement("a");
  link.href = href;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  const offerMarket = market ? `${market} offer${market !== country ? ` (home ${country})` : ""}` : "offer market unknown";
  link.textContent = `${name} · ${offerMarket}${points ? ` · ${points}` : ""} — ${generic ? "open EuroBonus portal home" : "shop-specific EuroBonus link"}`;
  Object.assign(link.style, { color: "#fff", textDecoration: "underline", fontWeight: "600" });
  chip.append(link);
  if (store.adblockActive && !isSasArrival) {
    const warn = document.createElement("span");
    warn.textContent = "⚠️";
    warn.title = "An ad blocker may interfere with affiliate tracking; arrival evidence does not guarantee points.";
    Object.assign(warn.style, { cursor: "help", fontSize: "12px" });
    chip.append(warn);
  }

  const close = document.createElement("button");
  close.textContent = "✕";
  close.title = "Hide on this site";
  Object.assign(close.style, {
    background: "transparent", color: isSasArrival ? "#a3e4b6" : "#aab4ee", border: "0",
    cursor: "pointer", font: "13px system-ui", padding: "0 2px", lineHeight: "1",
  });
  close.addEventListener("click", async () => {
    const hiddenStore = await getStore(["hidden"]);
    const hiddenList = (hiddenStore && hiddenStore.hidden) || [];
    if (!hiddenList.includes(host)) {
      await setStore({ hidden: [...hiddenList, host] });
    }
    chip.remove();
    chipEl = null;
  });
  chip.append(close);

  if (generation !== renderGeneration || pageUrl !== location.href) return;
  document.documentElement.appendChild(chip);

  chipEl = chip;
}

// ---- SPA Navigation support ----

let lastUrl = location.href;

function onUrlChange() {
  if (lastUrl === location.href) return;
  lastUrl = location.href;
  checkAndRender();
}

window.addEventListener("popstate", onUrlChange);

// Monkey-patch history methods to catch SPA pushes/replaces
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

// React immediately when the popup changes the active country.
browser.runtime.onMessage.addListener((msg) => {
  if (msg && (msg.type === "eb-country-changed" || msg.type === "eb-catalog-updated" || msg.type === "eb-home-only-changed")) {
    checkAndRender();
  }
});

// ---- Initial render ----

checkAndRender();
