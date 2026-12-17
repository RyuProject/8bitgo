import assert from "node:assert/strict";
import {MapRenderer} from "./src/renderer.js";

const pending = new Map();
let nextId = 1;
globalThis.requestAnimationFrame = callback => {
  const id = nextId++;
  pending.set(id, callback);
  return id;
};
globalThis.cancelAnimationFrame = id => pending.delete(id);

function paintAt(timestamp) {
  const entry = pending.entries().next().value;
  assert.ok(entry, "the animation loop should have a scheduled frame");
  const [id, callback] = entry;
  pending.delete(id);
  callback(timestamp);
}

const renderer = Object.create(MapRenderer.prototype);
const paintedImages = [];
renderer.ctx = {drawImage:(...args) => paintedImages.push(args)};
renderer.failedImages = new Set();
renderer.requested = new Map();
renderer.requestImage = () => { throw new Error("cached images should not request another decode"); };
const cachedCanvas = {};
const cachedWil = {url:"test.wil", images:new Map([[4, {canvas:cachedCanvas}]])};
assert.equal(renderer.drawImage(cachedWil, 4, 12, 24), undefined, "drawing a cached tile stays synchronous without allocating a Promise");
assert.deepEqual(paintedImages, [[cachedCanvas, 12, 24]], "cached tile images are drawn at the requested position");

const blendedImages = [];
const blendStack = [];
const blendCtx = {
  globalCompositeOperation:"source-over",
  save() { blendStack.push(this.globalCompositeOperation); },
  restore() { this.globalCompositeOperation = blendStack.pop(); },
  drawImage(canvas, x, y) { blendedImages.push({mode:this.globalCompositeOperation, canvas, x, y}); },
};
const blendRenderer = Object.create(MapRenderer.prototype);
blendRenderer.ctx = blendCtx;
const glowCanvas = {};
blendRenderer.drawFrontImage({image:{canvas:glowCanvas, width:32, height:32}, x:2, y:3, additive:true}, 4, 6);
blendRenderer.drawFrontImage({image:{canvas:cachedCanvas, width:32, height:32}, x:2, y:3, additive:false}, 4, 6);
assert.equal(blendedImages[0].mode, "lighter", "black-background map glow frames use additive blending");
assert.equal(blendedImages[1].mode, "source-over", "ordinary foreground sprites keep normal blending");
assert.equal(blendCtx.globalCompositeOperation, "source-over", "additive blending is restored after each glow draw");

const animationRenderer = Object.create(MapRenderer.prototype);
animationRenderer.animationFrame = null;
animationRenderer.lastAnimationFrameAt = -Infinity;
animationRenderer.tileAnimationStartedAt = null;
let draws = 0;
const tileFrames = [];
animationRenderer.draw = () => { draws += 1; tileFrames.push(animationRenderer.frame); };

animationRenderer.start();
animationRenderer.start();
assert.equal(pending.size, 1, "start is idempotent");
paintAt(0);
paintAt(16);
paintAt(33.4);
paintAt(50);
paintAt(66.8);
paintAt(100.2);
paintAt(133.6);
assert.equal(draws, 5, "renders are capped near 30 FPS");
assert.deepEqual(tileFrames, [0, 0, 0, 1, 1], "tile animation remains time-based at 10 ticks per second");

animationRenderer.stop();
assert.equal(pending.size, 0, "stop cancels the pending frame");
animationRenderer.stop();
animationRenderer.start();
paintAt(200);
assert.equal(draws, 6, "restart resumes animation immediately");
assert.equal(tileFrames.at(-1), 2, "tile animation time continues across stop and restart");
animationRenderer.stop();
assert.equal(pending.size, 0);

const redraw = new MapRenderer({getContext:() => ({imageSmoothingEnabled:true})}, {}, {resolveWil:() => new Promise(() => {})});
let coalescedDraws = 0;
redraw.draw = () => { coalescedDraws += 1; };
for (let id = 1; id <= 100; id++) {
  redraw.updateActorFromMessage({recog:id,param:id,tag:id,series:0,ident:10}, new Uint8Array(4));
}
assert.equal(redraw.actors.size, 100, "all actor updates are applied before the next paint");
assert.equal(pending.size, 1, "a burst of network messages shares one scheduled redraw");
paintAt(150);
assert.equal(coalescedDraws, 1, "the coalesced redraw executes once");

redraw.requestDraw();
redraw.start();
assert.equal(pending.size, 1, "starting continuous rendering replaces a queued one-off redraw");
paintAt(184);
redraw.requestDraw();
redraw.requestDraw();
assert.equal(pending.size, 1, "updates during gameplay reuse the continuous frame loop");
redraw.stop();
assert.equal(pending.size, 0, "stop also cancels any scheduled redraw");

console.log("Renderer scheduling passed: 30 FPS cap, idempotent start, coalesced redraws, stop, and restart.");
