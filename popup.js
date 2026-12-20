// Bonusradar – Popup country selection and catalog freshness.
const COUNTRY_NAME = { SE: "Sweden", NO: "Norway", DK: "Denmark" };
const select = document.getElementById("country");
const statusEl = document.getElementById("status");
const CATALOG_TTL_MS = 24 * 60 * 60 * 1000;

async function init() {
  const { country, marketSnapshots } = await browser.storage.local.get(["country", "marketSnapshots"]);
  select.value = country || "";
  renderStatus(country, marketSnapshots);
}
function renderStatus(country, snapshots) {
  const active = country || detectCountry();
  const label = COUNTRY_NAME[active] || active;
  const status = Object.keys(COUNTRY_NAME).map(c => {
    const snap = snapshots && snapshots[c];
    if (!snap || !snap.fetchedAt) return `${c}: catalog unavailable`;
    const stale = snap.stale || Date.now() - snap.fetchedAt >= CATALOG_TTL_MS;
    return `${c}: ${snap.count || 0} shops${stale ? " (stale)" : ""}`;
  }).join("; ");
  statusEl.textContent = `${country ? `Using ${label}.` : `Auto-detected: ${label}.`} ${status}.`;
}
select.addEventListener("change", async () => {
  const value = select.value || null;
  if (value) await browser.storage.local.set({ country: value });
  else await browser.storage.local.remove("country");
  const { marketSnapshots } = await browser.storage.local.get(["marketSnapshots"]);
  renderStatus(value, marketSnapshots);
  try {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (tab) browser.tabs.sendMessage(tab.id, { type: "eb-country-changed" }).catch(() => {});
  } catch (_) {}
});
if (browser.storage.onChanged) browser.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && (changes.marketSnapshots || changes.country)) init();
});
init();
