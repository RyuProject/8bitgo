import assert from "node:assert/strict";
import {parseMapProgressive} from "./src/map.js?v=mir2-sso-20261216-r12";
import {MapRenderer} from "./src/renderer.js";

const width = 200, height = 100, cellSize = 12, total = width * height;
const header = new Uint8Array(52);
const headerView = new DataView(header.buffer);
headerView.setUint16(0, width, true);
headerView.setUint16(2, height, true);
const fullCells = new Uint8Array(total * cellSize);
const fullView = new DataView(fullCells.buffer);
for (let x = 0; x < width; x++) {
  for (let y = 0; y < height; y++) fullView.setUint16((x * height + y) * cellSize, x + 2, true);
}

const reads = [];
const file = {
  length:header.byteLength + fullCells.byteLength,
  async read(offset, length) {
    reads.push({offset, length});
    if (offset === 0 && length === header.byteLength) return header;
    return fullCells.subarray(offset - 52, offset - 52 + length);
  },
};

const map = await parseMapProgressive(file, {spawnX:100, visibleColumns:20});
assert.equal(map.width, width);
assert.equal(map.height, height);
assert.deepEqual(reads[1], {offset:52 + 90 * height * cellSize, length:20 * height * cellSize});
assert.equal(map.cellAt(100, 50).back, 101, "spawn columns are decoded before the full map is downloaded");
assert.equal(map.cellAt(10, 10), undefined, "unloaded distant columns stay sparse");
assert.equal(map.loadRemaining, undefined, "the parser does not expose an eager full-map download");

// 客户端只排队玩家附近的列；不要在进入游戏后自动下载出生点以外的整张地图。
const scheduledTimers = [];
const originalSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = callback => { scheduledTimers.push(callback); return scheduledTimers.length; };
try {
  const renderer = new MapRenderer({width:960,height:640,getContext:() => ({imageSmoothingEnabled:true})}, {textContent:""}, {
    resolveMap:async () => file,
    resolveWil:async () => ({}),
  });
  renderer.draw = () => {};
  await renderer.loadMap("test", 100, 50);
  assert.equal(scheduledTimers.length, 0, "entering a map does not schedule a full-map background download");
  assert.ok(reads.every(({length}) => length < file.length), "no map request downloads the entire file");
} finally {
  globalThis.setTimeout = originalSetTimeout;
}

await map.ensureColumns(110, 20);
assert.equal(map.cellAt(110, 50).back, 111, "a player movement can request its next map columns on demand");
assert.equal(map.cellAt(129, 99).back, 130, "the requested adjacent band is fully decoded");
assert.equal(map.cellAt(10, 10), undefined, "on-demand loading leaves unrelated distant cells sparse");

const renderer = Object.create(MapRenderer.prototype);
renderer.map = map;
renderer.mapSpanColumns = 20;
renderer.player = {x:9, y:50, direction:4};
renderer.draw = () => {};
renderer.status = {textContent:""};
assert.equal(renderer.moveLocal(2), false, "movement waits safely when the next map cell is not loaded");
await map.ensureColumns(0, 20);
assert.equal(renderer.moveLocal(2), true, "movement resumes after the adjacent map range arrives");
assert.equal(renderer.player.x, 10);

assert.equal(map.loadRemaining, undefined, "no eager full-map loader remains");
assert.equal(map.cellAt(10, 10).back, 11, "requested distant columns become available on demand");
assert.equal(map.cellAt(10, 10), map.cellAt(10, 10), "decoded cells are cached for redraws");

const cacheMap = await parseMapProgressive(file, {spawnX:100, visibleColumns:width});
const firstCell = cacheMap.cellAt(0, 0);
for (let index = 0; index < 8192; index++) cacheMap.cellAt(index % width, Math.floor(index / width));
for (let index = 0; index < 10; index++) cacheMap.cellAt(0, 0);
cacheMap.cellAt(8192 % width, Math.floor(8192 / width));
assert.notEqual(cacheMap.cellAt(0, 0), firstCell, "the bounded FIFO cache evicts old cells despite redraw hits");
assert.equal(cacheMap.cellAt(0, 0), cacheMap.cellAt(0, 0), "an evicted cell is decoded once and reused again");
console.log("Map columns load progressively, and the redraw cache stays bounded with FIFO eviction.");
