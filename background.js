// In Chrome the background runs as a service worker, which loads a single
// file — so it must pull in its dependencies itself. In Firefox the manifest
// lists these in `background.scripts` and importScripts is undefined here, so
// this is skipped. Must run before any browser.* / match-helper use below.
if (typeof importScripts === "function") {
  importScripts("lib/compat.js", "lib/match.js");
}

// ===================== CONFIG =====================
const API_BASE = "https://onlineshopping.loyaltykey.com/api/browser-extension/sas";
// EuroBonus covers Sweden, Norway and Denmark on LoyaltyKey's API. All three
// are fetched and merged; COUNTRY_LOCALE comes from lib/match.js.
const REFRESH_MINUTES = 1440; // refresh the shop lists once a day
const DETAIL_TTL_MS = 24 * 60 * 60 * 1000;
// Affiliate networks LoyaltyKey's redirect chain routes through (the same
// ones content.js's cameViaAffiliateLink() recognizes by utm_source). We
// can't tell in advance which one a given shop uses — the portal resolves
// that client-side at click time — so this bait-checks all of them.
const AD_NETWORK_HOSTS = [
  "tradedoubler.com",
  "awin1.com",
  "dwin1.com",
  "adtraction.com",
  "partner-ads.com",
  "adservice.com",
];
// A host no content/ad blocker would touch (we already have permission for it).
// Used as a control: if even this can't be reached, the machine is offline and
// the probe is inconclusive — so we don't mistake "no network" for "blocked".
const CONTROL_HOST = "onlineshopping.loyaltykey.com";
const BAIT_TIMEOUT_MS = 4000;
// =================================================

const CATALOG_TIMEOUT_MS = 5000;
const RETRY_BASE_MS = 60 * 1000;
const RETRY_MAX_MS = 60 * 60 * 1000;
const CATALOG_TTL_MS = 24 * 60 * 60 * 1000;

// A malformed response must never replace a last-known-good market.
function validShopMap(map) {
  if (!map || typeof map !== "object" || Array.isArray(map)) return false;
  const entries = Object.entries(map);
  return entries.length > 0 && entries.every(([key, id]) => {
    const parsed = parseShopKey(key);
    return parsed && /^(?:[a-z0-9-]+\.)+[a-z0-9-]+$/i.test(parsed.domain) &&
      (typeof id === "string" && id.trim() !== "" || typeof id === "number" && Number.isFinite(id));
  });
}

async function fetchShopList(locale) {
  const controller = new AbortController();
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new Error("catalog timeout")); }, CATALOG_TIMEOUT_MS);
    });
    const request = (async () => {
      const res = await fetch(`${API_BASE}/${locale}/shops`, { credentials: "omit", signal: controller.signal });
      if (!res.ok) throw new Error("catalog HTTP failure");
      return await res.json();
    })();
    const map = await Promise.race([request, timeout]);
    return validShopMap(map) ? map : null;
  } catch (_) { return null; }
  finally { clearTimeout(timer); }
}

// Upgrade the old merged cache without asserting any new freshness.
function migrateSnapshots(stored) {
  if (stored.marketSnapshots) {
    for (const snap of Object.values(stored.marketSnapshots)) if (snap.index) snap.count = countShopIds(snap.index);
    return stored.marketSnapshots;
  }
  const snapshots = {};
  for (const [domain, entries] of Object.entries(stored.index || {})) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!COUNTRY_LOCALE[entry.country]) continue;
      const snap = snapshots[entry.country] ||= { index: {}, fetchedAt: stored.fetchedAt || 0, count: 0, stale: true, failures: 0, nextRetry: 0 };
      (snap.index[domain] ||= []).push(entry); snap.count++;
    }
  }
  for (const snap of Object.values(snapshots)) snap.count = countShopIds(snap.index);
  return snapshots;
}

let refreshInFlight = null;
async function refresh(force = true) {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    const stored = await browser.storage.local.get(["marketSnapshots", "index", "fetchedAt"]);
    const snapshots = migrateSnapshots(stored);
    const now = Date.now();
    await Promise.all(Object.keys(COUNTRY_LOCALE).map(async country => {
      const old = snapshots[country] || {index: {}, count: 0, fetchedAt: 0, failures: 0, nextRetry: 0, stale: true};
      if (!force && ((old.nextRetry && old.nextRetry > now) || (!old.stale && now - old.fetchedAt < CATALOG_TTL_MS))) return;
      const map = await fetchShopList(COUNTRY_LOCALE[country]);
      if (map) {
        const index = buildIndex(map, country);
        snapshots[country] = { index, count: countShopIds(index), fetchedAt: Date.now(), stale: false, failures: 0, nextRetry: 0 };
      }
      else {
        const failures = (old.failures || 0) + 1;
        snapshots[country] = { ...old, stale: true, failures, nextRetry: Date.now() + Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(failures - 1, 10)) };
      }
    }));
    const index = mergeIndices(...Object.values(snapshots).map(s => s.index));
    const counts = Object.fromEntries(Object.entries(snapshots).map(([c,s]) => [c,s.count]));
    await browser.storage.local.set({marketSnapshots: snapshots, index, counts});
    const retries = Object.values(snapshots).filter(s=>s.stale && s.nextRetry).map(s=>s.nextRetry);
    if (retries.length) browser.alarms.create("bonusradar-retry", {when: Math.max(Date.now() + 1000, Math.min(...retries))});
    try {
      const tabs = await browser.tabs.query({});
      await Promise.all(tabs.filter(t=>t.id != null).map(t=>browser.tabs.sendMessage(t.id, {type:"eb-catalog-updated"}).catch(()=>{})));
    } catch (_) {}
  })();
  try { return await refreshInFlight; } finally { refreshInFlight = null; }
}

// Bait-check: a bare no-cors fetch to a host. Returns true if the request
// couldn't go out at all (a blocker intercepted it, OR the host is
// unreachable/renamed/offline — a no-cors fetch can't tell those apart, which
// is why checkAdblock() below uses a control host and a majority threshold
// rather than trusting a single probe). A timeout also counts as "didn't go
// out". We only care whether it left, not what came back.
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
    return false; // request went out — not blocked
  } catch (_) {
    return true; // blocked, unreachable, or timed out
  } finally {
    clearTimeout(timer);
  }
}

async function checkAdblock() {
  // If we can't even reach a host nothing would block, the network is down —
  // inconclusive, so leave the previous state alone rather than false-warning.
  if (await probeBlocked(CONTROL_HOST)) return;

  const results = await Promise.all(AD_NETWORK_HOSTS.map(probeBlocked));
  const blocked = results.filter(Boolean).length;
  // A real content blocker blocks essentially all of these at once. Requiring a
  // majority means one renamed/unreachable domain can't trigger a false warning.
  const adblockActive = blocked >= Math.ceil(AD_NETWORK_HOSTS.length / 2);
  await browser.storage.local.set({ adblockActive, adblockCheckedAt: Date.now() });
  console.log(
    `[Bonusradar] ad-blocker probe — ${blocked}/${AD_NETWORK_HOSTS.length} blocked; warning: ${adblockActive}`
  );
}

async function fetchDetailJSON(url) {
  const controller = new AbortController(); let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new Error("detail timeout")); }, CATALOG_TIMEOUT_MS);
    });
    const request = (async () => {
      const res = await fetch(url, {credentials: "omit", signal: controller.signal});
      if (!res.ok) throw new Error("detail HTTP failure");
      return await res.json();
    })();
    return await Promise.race([request, timeout]);
  } finally { clearTimeout(timer); }
}

// Per-shop detail: points + the tracked clickthrough URL. Cached in storage.
async function getDetail(id, country) {
  const locale = COUNTRY_LOCALE[country] || COUNTRY_LOCALE.SE;
  const key = `bonusradar-detail:${country}:${id}`;
  try {
    const cached = await browser.storage.local.get(key);
    if (cached[key] && Date.now() - cached[key].at < DETAIL_TTL_MS) {
      return cached[key].v;
    }
  } catch (_) {}

  try {
    const json = await fetchDetailJSON(`${API_BASE}/${locale}/shops/${encodeURIComponent(id)}`);
    const d = json && json.data;
    if (!d) return null;
    const v = {
      name: d.name,
      points: Number(d.points) || 0,
      commissionType: d.commission_type,
      url: d.url, // the tracked "shop now" clickthrough
    };
    await browser.storage.local.set({ [key]: { at: Date.now(), v } });
    return v;
  } catch (e) {
    console.warn("[Bonusradar] detail fetch failed for", country, id, e);
    return null;
  }
}

// ---- Message handlers ----
function refreshAll() {
  refresh(false);
  checkAdblock();
}
browser.runtime.onInstalled.addListener(refreshAll);
browser.runtime.onStartup.addListener(refreshAll);
// Create the alarm only if it doesn't already exist. This top-level code re-runs
// every time the service worker / event page wakes (which is often — content
// scripts wake it on page loads); calling alarms.create unconditionally would
// reset the 24h countdown each time, so the periodic refresh would rarely fire.
browser.alarms.get("bonusradar-refresh").then((existing) => {
  if (!existing) {
    browser.alarms.create("bonusradar-refresh", { periodInMinutes: REFRESH_MINUTES });
  }
});
browser.alarms.onAlarm.addListener((a) => {
  if (a.name === "bonusradar-refresh") { refresh(true); checkAdblock(); }
  if (a.name === "bonusradar-retry") refresh(false);
});

async function handleMessage(msg) {
  // Shop detail request from content script
  if (msg && msg.type === "eb-detail") {
    return await getDetail(msg.id, msg.country);
  }

  // Storage proxy: content scripts can't call storage.* directly
  if (msg && msg.type === "eb-storage-get") {
    return await browser.storage.local.get(msg.keys);
  }

  if (msg && msg.type === "eb-storage-set") {
    await browser.storage.local.set(msg.data);
    return true;
  }

  return undefined;
}

// Return true + call sendResponse asynchronously. Firefox also accepts a
// Promise returned directly from the listener, but Chrome does NOT — it drops
// the value, leaving the sender's sendMessage promise unresolved. The
// return-true + sendResponse pattern is the only one that works in both.
browser.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  handleMessage(msg).then(sendResponse, (err) => {
    console.warn("[Bonusradar] message handler failed", err);
    sendResponse(null);
  });
  return true;
});
