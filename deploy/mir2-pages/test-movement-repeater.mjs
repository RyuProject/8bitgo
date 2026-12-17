import assert from "node:assert/strict";
import {MovementRepeater} from "./src/movement.js?v=mir2-sso-20261216-r9";

const originalSetTimeout = globalThis.setTimeout;
const originalClearTimeout = globalThis.clearTimeout;
const scheduled = new Map();
const cleared = [];
let nextTimer = 1;
globalThis.setTimeout = function(callback, delay) {
  assert.equal(this, globalThis, "浏览器 setTimeout 必须用 globalThis 作为接收者");
  const id = nextTimer++;
  scheduled.set(id, {callback, delay});
  return id;
};
globalThis.clearTimeout = function(id) {
  assert.equal(this, globalThis, "浏览器 clearTimeout 必须用 globalThis 作为接收者");
  cleared.push(id);
  scheduled.delete(id);
};

try {
  const moves = [];
  const repeater = new MovementRepeater(direction => moves.push(direction), {now:() => 0});
  repeater.press("ArrowUp", 0);
  assert.equal(scheduled.size, 1, "按下方向键应成功安排首次移动");
  const [firstId, first] = scheduled.entries().next().value;
  assert.equal(first.delay, 0, "首次移动无需等待服务端步频");
  scheduled.delete(firstId);
  first.callback();
  assert.deepEqual(moves, [0], "计时器触发后应发送一次移动");
  assert.equal(scheduled.values().next().value.delay, 600, "按住时按服务器步频重复移动");
  repeater.release("ArrowUp");
  assert.equal(scheduled.size, 0, "松开按键后应取消重复移动");
  assert.ok(cleared.length >= 2, "首次调度与松键都要正确清理计时器");
} finally {
  globalThis.setTimeout = originalSetTimeout;
  globalThis.clearTimeout = originalClearTimeout;
}

console.log("MovementRepeater uses browser timers safely and cancels repeats on key release.");
