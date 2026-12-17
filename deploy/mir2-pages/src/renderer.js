import {parseMapProgressive} from "./map.js?v=mir2-sso-20261216-r12";

const TILE_W = 48, TILE_H = 32;
const FRAME_INTERVAL_MS = 1000 / 30;
const TILE_ANIMATION_INTERVAL_MS = 100;

export class MapRenderer {
  constructor(canvas, status, catalog) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d", {alpha:false});
    this.ctx.imageSmoothingEnabled = false;
    this.status = status;
    this.catalog = catalog;
    this.map = null;
    this.player = null;
    this.actors = new Map();
    this.tiles = null;
    this.middle = null;
    this.objects = new Map();
    this.requested = new Map();
    this.failedImages = new Set();
    this.objectLoads = new Set();
    this.actorResources = new Map();
    this.actorResourceLoads = new Set();
    this.actorResourceFailures = new Set();
    this.frame = 0;
    this.animationFrame = null;
    this.pendingDrawFrame = null;
    this.lastAnimationFrameAt = -Infinity;
    this.tileAnimationStartedAt = null;
    this.mapSpanColumns = 32;
  }

  async loadMap(name, x, y) {
    this.status.textContent = `正在下载地图 ${name}…`;
    const file = await this.catalog.resolveMap(name);
    this.mapSpanColumns = Math.max(16, Math.ceil(this.canvas.width / TILE_W) + 12);
    const [map, tiles, middle] = await Promise.all([
      parseMapProgressive(file, {
        spawnX:x,
        visibleColumns:this.mapSpanColumns,
      }),
      this.catalog.resolveWil("Tiles.wil"),
      this.catalog.resolveWil("SmTiles.wil"),
    ]);
    this.map = map;
    this.player ??= {x, y, direction:4};
    this.player.x = clamp(x, 0, this.map.width - 1);
    this.player.y = clamp(y, 0, this.map.height - 1);
    this.tiles = tiles;
    this.middle = middle;
    if (!this.tiles || !this.middle) throw new Error("地图地砖资源不完整");
    this.status.textContent = `${name} · ${this.map.width}×${this.map.height}`;
    // 出生点周边已经足够绘制与移动；远处地图等玩家接近时再按列读取，避免冷启动后把整张大地图排队下载。
    this.draw();
  }

  setPlayer(player) {
    this.player = {...this.player, ...player};
    this.#ensureActorResources();
    this.requestDraw();
  }

  updateActorFromMessage(message, bodyBytes) {
    const actor = this.actors.get(message.recog) || {
      id:message.recog, x:message.param, y:message.tag,
      direction:message.series & 0xff, type:"unknown", action:{kind:"stand", startedAt:performance.now()},
    };
    actor.x = message.param;
    actor.y = message.tag;
    actor.direction = message.series & 0xff;
    const actions = {10:"stand", 11:"walk", 13:"walk", 14:"attack", 15:"attack", 16:"attack", 17:"attack", 18:"attack", 19:"attack", 24:"attack", 25:"attack", 26:"attack", 27:"stand", 32:"death", 34:"stand"};
    actor.action = {kind:actions[message.ident] || "stand", startedAt:performance.now()};
    if (message.ident === 32) actor.dead = true;
    if (message.ident === 34 || message.ident === 27) actor.dead = false;
    if (bodyBytes?.length >= 4) {
      const feature = new DataView(bodyBytes.buffer, bodyBytes.byteOffset, bodyBytes.byteLength).getUint32(0, true);
      actor.featureHex = Array.from(bodyBytes.subarray(0, 4), value => value.toString(16).padStart(2, "0")).join("");
      actor.race = feature & 0xff;
      actor.raceImg = (feature >>> 8) & 0xff;
      actor.appearance = (feature >>> 16) & 0xffff;
      actor.weapon = actor.race === 0 ? actor.raceImg : 0;
      actor.hair = actor.race === 0 ? (actor.appearance & 0xff) : 0;
      actor.dress = actor.race === 0 ? (actor.appearance >>> 8) : 0;
      actor.sex = actor.hair & 1;
      actor.type = actor.race === 0 ? "human" : (actor.race === 10 || actor.race === 11 || actor.race === 12 ? "npc" : "monster");
    }
    this.actors.set(message.recog, actor);
    this.#ensureActorResources();
    this.requestDraw();
  }

  updateActorFeature(id, bodyBytes) {
    const actor = this.actors.get(id);
    if (!actor || bodyBytes?.length < 8) return;
    const view = new DataView(bodyBytes.buffer, bodyBytes.byteOffset, bodyBytes.byteLength);
    const feature = view.getUint32(0, true), extra = view.getUint32(4, true);
    actor.featureHex = Array.from(bodyBytes.subarray(0, 4), value => value.toString(16).padStart(2, "0")).join("");
    actor.race = feature & 0xff;
    actor.raceImg = (feature >>> 8) & 0xff;
    actor.appearance = (feature >>> 16) & 0xffff;
    actor.weapon = actor.race === 0 ? actor.raceImg : 0;
    actor.hair = actor.race === 0 ? (actor.appearance & 0xff) : 0;
    actor.dress = actor.race === 0 ? (actor.appearance >>> 8) : 0;
    actor.sex = actor.hair & 1;
    actor.type = actor.race === 0 ? "human" : (actor.race === 10 || actor.race === 11 || actor.race === 12 ? "npc" : "monster");
    actor.onHorse = Boolean(extra & 0xff);
    actor.action = {kind:"stand", startedAt:performance.now()};
    this.#ensureActorResources();
    this.requestDraw();
  }

  removeActor(id) {
    this.actors.delete(id);
    this.requestDraw();
  }

  requestDraw() {
    // 网络消息和图片解码可能在一帧内连续完成；合并重绘，避免重复遍历整张可视地图。
    if (this.animationFrame !== null || this.pendingDrawFrame !== null) return;
    this.pendingDrawFrame = requestAnimationFrame(() => {
      this.pendingDrawFrame = null;
      this.draw();
    });
  }

  start() {
    if (this.animationFrame !== null) return;
    if (this.pendingDrawFrame !== null) cancelAnimationFrame(this.pendingDrawFrame);
    this.pendingDrawFrame = null;
    const tick = now => {
      this.animationFrame = null;
      if (this.tileAnimationStartedAt === null) this.tileAnimationStartedAt = now;
      this.frame = Math.floor((now - this.tileAnimationStartedAt) / TILE_ANIMATION_INTERVAL_MS);
      this.animationFrame = requestAnimationFrame(tick);
      if (now - this.lastAnimationFrameAt >= FRAME_INTERVAL_MS) {
        this.lastAnimationFrameAt = now;
        this.draw();
      }
    };
    this.animationFrame = requestAnimationFrame(tick);
  }

  stop() {
    if (this.animationFrame !== null) cancelAnimationFrame(this.animationFrame);
    if (this.pendingDrawFrame !== null) cancelAnimationFrame(this.pendingDrawFrame);
    this.animationFrame = null;
    this.pendingDrawFrame = null;
    this.lastAnimationFrameAt = -Infinity;
  }

  moveLocal(direction) {
    if (!this.player || !this.map) return false;
    const delta = DIRS[direction];
    const nx = this.player.x + delta[0], ny = this.player.y + delta[1];
    if (nx < 0 || ny < 0 || nx >= this.map.width || ny >= this.map.height) return false;
    const cell = this.map.cellAt(nx, ny);
    if (!cell) {
      const span = Math.min(this.map.width, this.mapSpanColumns || 32);
      const start = clamp(nx - Math.floor(span / 2), 0, this.map.width - span);
      void this.map.ensureColumns?.(start, span).then(() => {
        if (this.map?.cellAt(nx, ny)) this.requestDraw();
      }).catch(error => {
        this.status.textContent = `附近地图加载失败：${error.message}`;
        console.error("[Mir2] 附近地图加载失败", error);
      });
      return false;
    }
    if (cell.blocked || ((cell.door & 0x80) && !(cell.doorOffset & 0x80))) return false;
    this.player.x = nx; this.player.y = ny;
    this.player.direction = direction;
    this.player.action = {kind:"walk", startedAt:performance.now()};
    this.draw();
    const ahead = this.player.x + delta[0] * 8;
    const aheadY = this.player.y + delta[1] * 8;
    if (ahead >= 0 && ahead < this.map.width && aheadY >= 0 && aheadY < this.map.height && !this.map.cellAt(ahead, aheadY)) {
      const span = Math.min(this.map.width, this.mapSpanColumns || 32);
      const start = clamp(ahead - Math.floor(span / 2), 0, this.map.width - span);
      void this.map.ensureColumns?.(start, span).then(() => {
        if (this.map?.cellAt(ahead, aheadY)) this.requestDraw();
      }).catch(error => {
        this.status.textContent = `附近地图加载失败：${error.message}`;
        console.error("[Mir2] 附近地图加载失败", error);
      });
    }
    return true;
  }

  setAction(kind) {
    if (!this.player) return;
    this.player.action = {kind, startedAt:performance.now()};
    this.requestDraw();
  }

  draw() {
    if (!this.map || !this.tiles || !this.middle) return;
    const ctx = this.ctx, canvas = this.canvas, m = this.map, p = this.player;
    ctx.fillStyle = "#12251c"; ctx.fillRect(0, 0, canvas.width, canvas.height);
    const camX = p.x * TILE_W + TILE_W / 2 - canvas.width / 2;
    const camY = p.y * TILE_H + TILE_H / 2 - canvas.height / 2;
    const x0 = clamp(Math.floor(camX / TILE_W) - 3, 0, m.width - 1), x1 = clamp(Math.ceil((camX + canvas.width) / TILE_W) + 3, 0, m.width - 1);
    const y0 = clamp(Math.floor(camY / TILE_H) - 3, 0, m.height - 1), y1 = clamp(Math.ceil((camY + canvas.height) / TILE_H) + 3, 0, m.height - 1);
    for (let y = y0 - (y0 % 2); y <= y1; y += 2) for (let x = x0 - (x0 % 2); x <= x1; x += 2) {
      const tile = m.cellAt(x, y)?.back;
      if (tile >= 0) this.drawImage(this.tiles, tile, x * TILE_W - camX, y * TILE_H - camY);
    }
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const middle = m.cellAt(x, y)?.middle;
      if (middle >= 0) this.drawImage(this.middle, middle, x * TILE_W - camX, y * TILE_H - camY);
    }
    const smallFront = [], largeFront = [];
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const cell = m.cellAt(x, y);
      if (!cell) continue;
      if (cell.front < 0) continue;
      const image = this.frontImage(cell);
      if (!image) continue;
      const item = {image, x, y};
      if (!(cell.aniFrame & 0x80) && image.width === TILE_W && image.height === TILE_H) smallFront.push(item);
      else largeFront.push(item);
    }
    for (const item of smallFront) this.drawFrontImage(item, camX, camY);
    const visibleActors = [...this.actors.values(), p]
      .filter(actor => actor && actor.x >= x0 && actor.x <= x1 && actor.y >= y0 && actor.y <= y1)
      .sort((a, b) => a.y - b.y || a.x - b.x || (a.id || 0) - (b.id || 0));
    for (let y = y0; y <= y1; y++) {
      for (const actor of visibleActors) if (actor.y === y) this.drawActor(actor, camX, camY, actor === p);
      for (const item of largeFront) if (item.y === y) this.drawFrontImage(item, camX, camY);
    }
    if (new URLSearchParams(location.search).get("mir2Debug") === "actors") this.#drawActorDebug(visibleActors);
    ctx.fillStyle = "#0009"; ctx.fillRect(12, 12, 170, 48);
    ctx.fillStyle = "#e5d19a"; ctx.font = "14px sans-serif";
    ctx.fillText(`坐标 ${p.x}, ${p.y}`, 24, 32); ctx.fillText("ESC 断开连接", 24, 51);
  }

  frontImage(cell) {
    const wil = this.#objectsFile(cell.area);
    if (!wil) return null;
    const index = this.#frontIndex(cell);
    const image = wil.images.get(index);
    if (!image && !this.failedImages.has(`${wil.url}:${index}`)) this.requestImage(wil, index);
    return image || null;
  }

  #frontIndex(cell) {
    const animated = cell.aniFrame & 0x7f;
    return cell.front + (animated ? this.frame % (animated + animated * cell.aniTick) / (1 + cell.aniTick) | 0 : 0);
  }

  #objectsFile(area) {
    if (!this.objects.has(area) && !this.objectLoads.has(area)) {
      const name = area === 0 ? "Objects.wil" : `Objects${area + 1}.wil`;
      this.objectLoads.add(area);
      this.catalog.resolveWil(name).then(wil => {
        this.objects.set(area, wil);
        this.objectLoads.delete(area);
        this.requestDraw();
      }).catch(() => { this.objects.set(area, null); this.objectLoads.delete(area); });
    }
    return this.objects.get(area);
  }

  drawFrontImage(item, camX, camY) {
    const {image, x, y} = item;
    const dx = x * TILE_W - camX, dy = y * TILE_H - camY - image.height + TILE_H;
    this.ctx.drawImage(image.canvas, dx, dy);
  }

  requestImage(wil, index) {
    if (!wil || !Number.isInteger(index) || index < 0) return;
    const key = `${wil.url}:${index}`;
    if (this.failedImages.has(key) || this.requested.has(key) || wil.images.has(index)) return;
    const pending = wil.image(index).then(image => {
      if (!image) this.failedImages.add(key);
      this.requestDraw();
    }).catch(() => {
      this.failedImages.add(key);
    }).finally(() => this.requested.delete(key));
    this.requested.set(key, pending);
  }

  // 每帧会对可视地砖反复调用；这里没有异步操作，保持同步可避免持续分配无用 Promise。
  drawImage(wil, index, x, y) {
    const key = `${wil.url}:${index}`;
    if (this.failedImages.has(key)) return;
    const image = wil.images.get(index);
    if (image) { this.ctx.drawImage(image.canvas, x, y); return; }
    this.requestImage(wil, index);
  }

  drawActor(actor, camX, camY, isPlayer = false) {
    const x = actor.x * TILE_W - camX + TILE_W / 2;
    const y = actor.y * TILE_H - camY + TILE_H / 2;
    const ctx = this.ctx;
    const hum = this.actorResources.get("Hum.wil");
    if (hum && (isPlayer || actor.type === "human")) {
      const frameInfo = actorFrame(actor);
      const frame = frameInfo.index;
      const bodyIndex = 600 * (actor.dress || 0) + frame;
      let body = hum.images.get(bodyIndex);
      if (!body) this.requestImage(hum, bodyIndex);
      if (!body && actor.dress) {
        body = hum.images.get(frame);
        if (!body) this.requestImage(hum, frame);
      }
      const worldX = actor.x * TILE_W - camX, worldY = actor.y * TILE_H - camY;
      if (body) {
        this.drawActorImage(body, worldX, worldY);
        const weapon = this.actorResources.get("Weapon.wil");
        const weaponIndex = 600 * (actor.weapon || 0) + frame;
        if (weapon && actor.weapon >= 2) {
          const image = weapon.images.get(weaponIndex);
          if (image) this.drawActorImage(image, worldX, worldY); else this.requestImage(weapon, weaponIndex);
        }
        const hair = this.actorResources.get("Hair.wil");
        if (hair && actor.hair > 0) {
          const count = Math.floor(hair.count / 600 / 2);
          const hairStyle = Math.min(actor.hair, Math.max(0, count - 1)) * 2;
          const hairIndex = 600 * (hairStyle + (actor.sex || 0)) + frame;
          const image = hair.images.get(hairIndex);
          if (image) this.drawActorImage(image, worldX, worldY); else this.requestImage(hair, hairIndex);
        }
        if (actor.dead) ctx.globalAlpha = 0.45;
        if (actor.name) { ctx.fillStyle = "#fff3c9"; ctx.font = "12px sans-serif"; ctx.textAlign = "center"; ctx.fillText(actor.name, x, y - 27); ctx.textAlign = "start"; }
        ctx.globalAlpha = 1;
        return;
      }
    }
    const sprite = actorSprite(actor);
    if (sprite) {
      this.#ensureActorResource(sprite.file);
      const wil = this.actorResources.get(sprite.file);
      if (wil) {
        let index = sprite.index;
        if (index >= wil.count) index = sprite.base;
        if (index < wil.count) {
          const image = wil.images.get(index);
          if (!image) this.requestImage(wil, index);
          if (image) {
            const worldX = actor.x * TILE_W - camX, worldY = actor.y * TILE_H - camY;
            if (actor.dead) ctx.globalAlpha = 0.45;
            this.drawActorImage(image, worldX, worldY);
            if (actor.name) { ctx.fillStyle = "#fff3c9"; ctx.font = "12px sans-serif"; ctx.textAlign = "center"; ctx.fillText(actor.name, x, y - Math.max(24, image.height / 2), 160); ctx.textAlign = "start"; }
            ctx.globalAlpha = 1;
            return;
          }
        }
      }
    }
    ctx.fillStyle = actor.type === "npc" ? "#648c50" : actor.type === "monster" ? "#8a483f" : "#7b321f";
    ctx.fillRect(x - 7, y - 2, 14, 12);
    ctx.fillStyle = actor.type === "npc" ? "#c5d887" : "#d6b363"; ctx.beginPath(); ctx.arc(x, y - 7, 6, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = "#fff3c9"; ctx.fillRect(x - 2, y - 9, 4, 3);
    if (actor.name || isPlayer) { ctx.fillStyle = "#fff"; ctx.font = "12px sans-serif"; ctx.textAlign = "center"; ctx.fillText(actor.name || "我", x, y - 16); ctx.textAlign = "start"; }
  }

  #ensureActorResources() {
    for (const name of ["Hum.wil", "Hair.wil", "Weapon.wil"]) {
      this.#ensureActorResource(name);
    }
  }

  #ensureActorResource(name) {
    if (this.actorResources.has(name) || this.actorResourceLoads.has(name) || this.actorResourceFailures.has(name)) return;
    this.actorResourceLoads.add(name);
    this.catalog.resolveWil(name).then(wil => {
      if (wil) this.actorResources.set(name, wil);
      else this.actorResourceFailures.add(name);
      this.actorResourceLoads.delete(name);
      this.requestDraw();
    }).catch(() => {
      this.actorResourceLoads.delete(name);
      this.actorResourceFailures.add(name);
    });
  }

  #drawActorDebug(actors) {
    const ctx = this.ctx;
    const rows = actors.slice(0, 12).map(actor => {
      const sprite = actorSprite(actor);
      if (!sprite) return `id${actor.id ?? "P"} race=${actor.race ?? "?"} appr=${actor.appearance ?? "?"} ${actor.type} sprite=none bytes=${actor.featureHex ?? "?"}`;
      const wil = this.actorResources.get(sprite.file);
      const image = wil?.images.get(sprite.index);
      const state = wil ? (image ? `image=${image.width}x${image.height}` : "image=pending")
        : this.actorResourceFailures.has(sprite.file) ? "resource=failed"
          : this.actorResourceLoads.has(sprite.file) ? "resource=loading" : "resource=idle";
      return `id${actor.id ?? "P"} race=${actor.race ?? "?"} appr=${actor.appearance ?? "?"} ${actor.type} ${sprite.file}#${sprite.index}/${wil?.count ?? "?"} ${state} bytes=${actor.featureHex ?? "?"}`;
    });
    const height = 28 + rows.length * 18;
    ctx.fillStyle = "#000d"; ctx.fillRect(this.canvas.width - 430, 12, 418, height);
    ctx.fillStyle = "#fff"; ctx.font = "11px monospace";
    ctx.fillText(`actor debug · ${actors.length} visible · NPC ${this.actorResources.get("Npc.wil")?.count ?? (this.actorResourceLoads.has("Npc.wil") ? "loading" : "missing")}`, this.canvas.width - 420, 28);
    rows.forEach((row, index) => ctx.fillText(row.slice(0, 74), this.canvas.width - 420, 48 + index * 18));
  }

  drawActorImage(image, worldX, worldY) {
    this.ctx.drawImage(image.canvas, worldX + image.hotX, worldY + image.hotY);
  }
}

const DIRS = [[0,-1],[1,-1],[1,0],[1,1],[0,1],[-1,1],[-1,0],[-1,-1]];

function actorSprite(actor) {
  if (!Number.isInteger(actor.appearance) || actor.appearance < 0) return null;
  const direction = ((actor.direction || 0) % 8 + 8) % 8;
  const elapsed = Math.max(0, performance.now() - (actor.action?.startedAt || 0));
  if (actor.type === "npc") {
    const base = actor.appearance * 60;
    // NPC 每个外观占 60 张图，每个方向 6 张；只取四张有效动作帧。
    const step = Math.floor(elapsed / 240) % 4;
    return {file:"Npc.wil", base, index:base + direction * 6 + step};
  }
  if (actor.type !== "monster") return null;
  const appearance = actor.appearance;
  const fileNumber = Math.floor(appearance / 10) + 1;
  if (fileNumber < 1 || fileNumber > 28) return null;
  const slot = appearance % 10;
  const base = monsterFrameGroupStart(fileNumber, slot);
  if (base < 0) return null;
  const action = actor.action?.kind || "stand";
  const layout = action === "walk" ? {start:40, count:6, interval:110}
    : action === "attack" ? {start:100, count:10, interval:90}
      : action === "death" ? {start:220, count:10, interval:120}
        : {start:0, count:4, interval:220};
  const elapsedFrames = Math.floor(elapsed / layout.interval);
  if (action !== "stand" && action !== "death" && elapsedFrames >= layout.count) {
    actor.action = {kind:"stand", startedAt:performance.now()};
    return actorSprite(actor);
  }
  const step = action === "death" ? Math.min(layout.count - 1, elapsedFrames) : elapsedFrames % layout.count;
  return {file:`Mon${fileNumber}.wil`, base, index:base + layout.start + direction * layout.count + step};
}

function monsterFrameGroupStart(fileNumber, slot) {
  const special = {
    19:[0,520,950,1574,1934,2294,2654,3014],
    20:[0,370,810,1250,1630,2010,2390],
    21:[0,360,720,1080,1440,1800,2350,3060],
    22:[0,460,820,1180,1540,1900,2440,2570,2700],
    23:[0,430,1290,1810],
  };
  if (special[fileNumber]) return special[fileNumber][slot] ?? slot * 360;
  if (fileNumber === 1) return slot * 280;
  if (fileNumber === 2) return slot * 230;
  if (fileNumber === 5 && slot === 1) return 600;
  if (fileNumber === 6) return slot * 430;
  if (fileNumber === 7) return slot * 440;
  if (fileNumber === 18) return slot === 2 ? 920 : slot * 350;
  return slot * 360;
}

function actorFrame(player) {
  const action = player.action || {kind:"stand", startedAt:performance.now()};
  let start, count, skip, frameTime;
  if (action.kind === "walk") { start=64; count=6; skip=2; frameTime=90; }
  else if (action.kind === "attack") { start=200; count=6; skip=2; frameTime=85; }
  else { start=0; count=4; skip=4; frameTime=200; }
  let step = Math.floor((performance.now() - action.startedAt) / frameTime);
  if (action.kind !== "stand" && step >= count) {
    action.kind = "stand"; action.startedAt = performance.now();
    start=0; count=4; skip=4; frameTime=200; step=0;
  }
  return {index:start + player.direction * (count + skip) + step % count};
}
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
