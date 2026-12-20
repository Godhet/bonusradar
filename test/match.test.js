// Run with:  node test/match.test.js
const assert = require("assert");
const {
  buildIndex,
  mergeIndices,
  matchPartner,
  matchExtraPartner,
  cameViaSasAmazonTag,
  normalizeHost,
  parseShopKey,
} = require("../lib/match.js");

const seIndex = buildIndex(
  {
    "adlibris.com": "A-SE",
    "elgiganten.se": "E-SE",
    "brand.com/se": "BSE-SE",
    "brand.com": "B-SE",
  },
  "SE"
);
const noIndex = buildIndex(
  {
    "adlibris.com": "A-NO", // partner in both SE and NO, different shop id
    "elkjop.no": "ELK-NO",
  },
  "NO"
);
const index = mergeIndices(seIndex, noIndex);

// normalizeHost
assert.strictEqual(normalizeHost("www.Adlibris.com"), "adlibris.com");
assert.strictEqual(normalizeHost("https://store.nike.com/x"), "store.nike.com");

// parseShopKey
assert.deepStrictEqual(parseShopKey("www.Foo.com/SE"), { domain: "foo.com", path: "/se" });

// matching, no preferred country given -> first entry found
assert.strictEqual(matchPartner("www.elgiganten.se", "/x", index).id, "E-SE");
assert.strictEqual(matchPartner("notapartner.com", "/", index), null);

// path-scoped: /se goes to BSE, everything else to bare B
assert.strictEqual(matchPartner("brand.com", "/se/books", index, "SE").id, "BSE-SE");
assert.strictEqual(matchPartner("brand.com", "/other", index, "SE").id, "B-SE");

// multi-country: prefer the active country when a domain is a partner in more than one
assert.strictEqual(matchPartner("adlibris.com", "/", index, "SE").id, "A-SE");
assert.strictEqual(matchPartner("adlibris.com", "/", index, "NO").id, "A-NO");
// no preference for a country the domain isn't in -> falls back to whatever exists
assert.strictEqual(matchPartner("adlibris.com", "/", index, "DK").id, "A-SE");

// only listed in one country's catalog -> still matches regardless of active country
assert.strictEqual(matchPartner("www.elkjop.no", "/", index, "SE").id, "ELK-NO");

// Home-only filtering occurs before path and fallback selection.
const splitIndex = mergeIndices(buildIndex({'split.example':'home'},'SE'), buildIndex({'split.example/special':'foreign'},'NO'));
assert.strictEqual(matchPartner('split.example','/special/item',splitIndex,'SE',true).id,'home');
assert.strictEqual(matchPartner('split.example','/special/item',splitIndex,'DK',true),null);
assert.strictEqual(matchPartner('split.example','/special/item',splitIndex,'DK',false).id,'foreign');

// extra partners (Amazon etc.) — matched by host, www/subdomain aware, not in the API index
assert.strictEqual(matchPartner("www.amazon.se", "/", index), null); // not in API index
assert.strictEqual(matchExtraPartner("www.amazon.se").name, "Amazon");
assert.ok(matchExtraPartner("amazon.se").url.startsWith("https://onlineshopping.flysas.com/"));
assert.strictEqual(matchExtraPartner("smile.amazon.se").name, "Amazon"); // subdomain
assert.strictEqual(matchExtraPartner("amazon.de"), null); // only amazon.se configured
assert.strictEqual(matchExtraPartner("notamazon.com"), null);

// SAS Amazon Associates tag detection (the green-state signal for Amazon)
assert.strictEqual(cameViaSasAmazonTag("amazon.se", "?tag=sasonlinesh0f-21&ascsubtag=x"), true);
assert.strictEqual(cameViaSasAmazonTag("amazon.se", "?tag=someoneelse-21"), false);
assert.strictEqual(cameViaSasAmazonTag("amazon.se", ""), false);

assert.strictEqual(cameViaSasAmazonTag("shop.example", "?tag=sasonlinesh0f-21"), false);
assert.strictEqual(cameViaSasAmazonTag("amazon.se.evil.example", "?tag=sasonlinesh0f-21"), false);

console.log("All matcher tests passed ✓");
