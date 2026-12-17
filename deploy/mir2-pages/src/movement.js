// 服务端默认步频是 600ms；浏览器自动重复远快于此值，会堆积请求并让预测坐标被服务端回正。
export class MovementRepeater {
  constructor(move, {
    intervalMs = 600,
    now = () => performance.now(),
    // 浏览器原生计时器要求以 globalThis 为 this；包一层避免作为实例方法调用时触发 Illegal invocation。
    setTimer = (callback, delay) => globalThis.setTimeout(callback, delay),
    clearTimer = timer => globalThis.clearTimeout(timer),
  } = {}) {
    this.move = move;
    this.intervalMs = intervalMs;
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.heldKeys = new Map();
    this.direction = null;
    this.nextMoveAt = 0;
    this.timer = 0;
  }

  press(key, direction) {
    if (this.heldKeys.has(key)) return;
    this.heldKeys.set(key, direction);
    this.direction = direction;
    this.#schedule();
  }

  release(key) {
    if (!this.heldKeys.delete(key)) return;
    this.direction = [...this.heldKeys.values()].at(-1) ?? null;
    this.#schedule();
  }

  releaseAll() {
    this.heldKeys.clear();
    this.direction = null;
    this.clearTimer(this.timer);
    this.timer = 0;
  }

  #schedule() {
    this.clearTimer(this.timer);
    this.timer = 0;
    if (this.direction === null) return;
    const delay = Math.max(0, this.nextMoveAt - this.now());
    this.timer = this.setTimer(() => {
      this.timer = 0;
      const direction = this.direction;
      if (direction === null) return;
      this.move(direction);
      this.nextMoveAt = this.now() + this.intervalMs;
      this.#schedule();
    }, delay);
  }
}
