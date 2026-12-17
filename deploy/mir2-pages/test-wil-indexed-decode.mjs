import assert from "node:assert/strict";
const testVersion = "asset-manifest-test";
const {AssetCatalog, decodeIndexedPixels} = await import(`./src/assets.js?v=${testVersion}`);

const palette = new Uint8Array(256 * 4);
palette.set([1, 2, 3, 255], 4);
palette.set([4, 5, 6, 255], 8);
palette.set([7, 8, 9, 255], 12);
const raw = new Uint8Array([3, 0, 0, 0, 1, 2, 0, 0]);
const pixels = decodeIndexedPixels(raw, palette, 2, 2, 4);
assert.deepEqual([...pixels], [
  1, 2, 3, 255, 4, 5, 6, 255,
  7, 8, 9, 255, 0, 0, 0, 0,
], "indexed pixels preserve palette colors, bottom-up rows, and transparent index zero");

const originalFetch = globalThis.fetch;
const manifestRequests = [];
globalThis.fetch = async (url, options) => {
  manifestRequests.push({url:String(url), options});
  return {ok:true, json:async () => ({maps:{}})};
};
const catalog = new AssetCatalog("https://assets.8bitgo.com/mir2");
await catalog.loadManifest();
await catalog.loadManifest();
assert.equal(manifestRequests.length, 1, "manifest is fetched once and cached in memory");
assert.match(manifestRequests[0].url, new RegExp(`/manifest\\.json\\?v=${testVersion}$`));
assert.equal(manifestRequests[0].options.credentials, "omit");
globalThis.fetch = originalFetch;

const width = 1024, height = 1024, rowBytes = width;
const largeRaw = new Uint8Array(width * height);
for (let i = 0; i < largeRaw.length; i++) largeRaw[i] = i & 0xff;
const start = performance.now();
decodeIndexedPixels(largeRaw, palette, width, height, rowBytes);
const elapsed = performance.now() - start;
console.log(`Indexed WIL decode passed; 1,048,576 pixels in ${elapsed.toFixed(1)} ms on this Node runtime.`);
