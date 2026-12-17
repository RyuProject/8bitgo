import assert from "node:assert/strict";
import {MapRenderer} from "./src/renderer.js";

let finishCells;
const cells = new Promise(resolve => { finishCells = resolve; });
const pendingWils = new Map();
const started = [];
const header = new Uint8Array(52);
new DataView(header.buffer).setUint16(0, 1, true);
new DataView(header.buffer).setUint16(2, 1, true);
const cellBytes = new Uint8Array(12);
const file = {
  length:64,
  read(offset, length) {
    if (offset === 0 && length === 52) return Promise.resolve(header);
    if (offset === 52 && length === 12) return cells;
    throw new Error(`unexpected map read ${offset}/${length}`);
  },
};
const catalog = {
  async resolveMap() { return file; },
  resolveWil(name) {
    started.push(name);
    return new Promise(resolve => pendingWils.set(name, resolve));
  },
};
const renderer = Object.create(MapRenderer.prototype);
renderer.catalog = catalog;
renderer.canvas = {width:640};
renderer.status = {textContent:""};
renderer.player = null;
renderer.draw = () => {};

const loading = renderer.loadMap("test.map", 5, 7);
await Promise.resolve();
await Promise.resolve();
assert.deepEqual(started, ["Tiles.wil", "SmTiles.wil"], "tile resources start while map cell ranges are still loading");

finishCells(cellBytes);
pendingWils.get("Tiles.wil")({});
pendingWils.get("SmTiles.wil")({});
await loading;
assert.equal(renderer.map.width, 1);
assert.equal(renderer.map.height, 1);
assert.deepEqual(renderer.player, {x:0, y:0, direction:4}, "spawn coordinates are clamped after map parsing");
assert.equal(renderer.status.textContent, "test.map · 1×1");
console.log("Map and tile resource loading overlap; the renderer finishes with clamped spawn coordinates.");
