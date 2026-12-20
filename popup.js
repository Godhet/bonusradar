// Bonusradar – Popup country selection and catalog freshness.
const COUNTRY_NAME = { SE: "Sweden", NO: "Norway", DK: "Denmark" };
const select = document.getElementById("country");
const homeOnlyBox = document.getElementById("home-only");
const statusEl = document.getElementById("status");
const CATALOG_TTL_MS = 24 * 60 * 60 * 1000;

async function init() {
  const { country, homeOnly, marketSnapshots } = await browser.storage.local.get(["country", "homeOnly", "marketSnapshots"]);
  select.value = country || "";
  homeOnlyBox.checked = homeOnly === true;
  renderStatus(country, marketSnapshots);
}
function renderStatus(country, snapshots) {
  const active = country || detectCountry();
  const label = COUNTRY_NAME[active] || active;
  const status = Object.keys(COUNTRY_NAME).map(c => {
    const snap = snapshots && snapshots[c];
    if (!snap || !snap.fetchedAt) return `${c}: catalog unavailable`;
    const stale = snap.stale || Date.now() - snap.fetchedAt >= CATALOG_TTL_MS;
    const shops = snap.index ? `${countShopIds(snap.index)} shops` : "shop count unavailable";
    return `${c}: ${shops}${stale ? " (stale)" : ""}`;
  }).join("; ");
  statusEl.textContent = `${country ? `Using ${label}.` : `Auto-detected: ${label}.`} ${status}.`;
}
async function notifyTab(type) {
  try {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (tab) await browser.tabs.sendMessage(tab.id, { type });
  } catch (_) {}
}
select.addEventListener("change", async () => {
  const value = select.value || null;
  if (value) await browser.storage.local.set({ country: value });
  else await browser.storage.local.remove("country");
  const { marketSnapshots } = await browser.storage.local.get(["marketSnapshots"]);
  renderStatus(value, marketSnapshots);
  await notifyTab("eb-country-changed");
});
homeOnlyBox.addEventListener("change", async () => {
  await browser.storage.local.set({homeOnly:homeOnlyBox.checked});
  await notifyTab("eb-home-only-changed");
});
if (browser.storage.onChanged) browser.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && (changes.marketSnapshots || changes.country || changes.homeOnly)) init();
});
init();
