import {AssetCatalog} from "./assets.js?v=mir2-sso-20261217-r13";
import {Mir2Connection} from "./network.js?v=mir2-sso-20261216-r14";
import {MovementRepeater} from "./movement.js?v=mir2-sso-20261216-r9";
import {MapRenderer} from "./renderer.js?v=mir2-sso-20261217-r24";

const config = window.MIR2_CONFIG || {};
const websocketUrl = config.websocketUrl || `wss://${location.host}/ws`;
const assetBaseUrl = config.assetBaseUrl || "";
const loginScreen = document.querySelector("#login-screen");
const characterScreen = document.querySelector("#character-screen");
const gameScreen = document.querySelector("#game-screen");
const loginError = document.querySelector("#login-error");
const loginButton = document.querySelector("#login-8bitgo");
const characterError = document.querySelector("#character-error");
const connectionState = document.querySelector("#connection-state");
const characterList = document.querySelector("#character-list");
const canvas = document.querySelector("#game");
const gameStatus = document.querySelector("#game-status");

let connection = null;
let renderer = null;
let catalog = null;
let gameReady = false;
let loginPending = false;
let mapLoadState = "idle";
let blockedStatusTimer = 0;

function clearBlockedMovementStatus() {
  if (blockedStatusTimer) clearTimeout(blockedStatusTimer);
  blockedStatusTimer = 0;
  if (gameStatus.textContent === "移动被阻挡") gameStatus.textContent = connection?.map || "游戏中";
}

function makeLoginClient() {
  if (!window.EightBitGoGameSDK?.createLoginClient) return null;
  return window.EightBitGoGameSDK.createLoginClient({
    clientId: config.eightBitGoClientId,
    redirectUri: config.eightBitGoRedirectUri,
  });
}

function setLoginBusy(busy, label = "使用 8BitGo 账号登录") {
  loginPending = busy;
  loginButton.disabled = busy;
  loginButton.textContent = label;
}

async function exchangeAuthorization(authorization) {
  // 授权码拿到后先并行建立 WebSocket；游戏凭据仍等服务端交换成功后才发送。
  const client = new Mir2Connection(websocketUrl);
  connection = client;
  wireConnection(client);
  client.preconnect();
  let response;
  try {
    response = await fetch(config.authUrl, {
      method: "POST",
      mode: "cors",
      credentials: "omit",
      redirect: "error",
      headers: {"Content-Type":"application/json"},
      body: JSON.stringify({code:authorization.code, codeVerifier:authorization.codeVerifier, redirectUri:config.eightBitGoRedirectUri}),
    });
  } catch {
    client.close();
    throw new Error("连接不到热血传奇登录服务，请稍后重试。登录授权已完成，无需重新输入账号。");
  }
  if (!response.ok) {
    client.close();
    throw new Error(response.status === 401 ? "8BitGo 登录验证已过期，请重新授权。" : `热血传奇登录服务暂不可用（${response.status}）。`);
  }
  let credentials;
  try { credentials = await response.json(); }
  catch {
    client.close();
    throw new Error("登录服务返回了无法读取的游戏凭据，请稍后重试。");
  }
  if (!credentials || typeof credentials !== "object" || !/^[a-z0-9]{10}$/.test(credentials.account) || !/^[a-z0-9]{10}$/.test(credentials.password)) {
    client.close();
    throw new Error("登录服务返回了无效的游戏账号，请联系管理员。");
  }
  client.bootstrap(credentials.account, credentials.password);
}

async function completeLogin(authorization) {
  loginError.textContent = "";
  setLoginBusy(true, "正在连接游戏服务器…");
  try {
    await exchangeAuthorization(authorization);
  } catch (error) {
    loginError.textContent = error instanceof Error ? error.message : "登录未完成，请重试。";
  } finally {
    if (!connection) setLoginBusy(false);
    else setLoginBusy(true, "正在连接游戏服务器…");
  }
}

loginButton.addEventListener("click", async () => {
  if (loginPending) return;
  loginError.textContent = "";
  const loginClient = makeLoginClient();
  if (!loginClient) {
    loginError.textContent = "8BitGo 登录组件未能加载，请刷新页面后重试。";
    return;
  }
  setLoginBusy(true, "正在打开 8BitGo 登录…");
  try {
    await completeLogin(await loginClient.login());
  } catch (error) {
    loginError.textContent = error instanceof Error ? error.message : "登录未完成，请重试。";
    setLoginBusy(false);
  }
});

// 8BitGo 内嵌页在已登录且已授权时自动续接；独立打开或首次授权仍显示登录按钮。
void (async () => {
  for (let attempt = 0; attempt < 30 && !window.EightBitGoGameSDK?.createLoginClient; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const loginClient = makeLoginClient();
  if (!loginClient?.trySilentLogin) return;
  try {
    const authorization = await loginClient.trySilentLogin();
    if (authorization) await completeLogin(authorization);
  } catch (error) {
    // 没有主站登录态、尚未授权或父页暂时离线都保留手动登录入口，不阻止游戏加载。
    console.info("[Mir2] 静默登录未完成，等待玩家点击登录", error instanceof Error ? error.message : String(error));
  }
})();

document.querySelector("#create-form").addEventListener("submit", event => {
  event.preventDefault();
  characterError.textContent = "";
  const name = document.querySelector("#character-name").value.trim();
  const job = Number(document.querySelector("#character-job").value);
  if (name.length < 2) { characterError.textContent = "角色名称至少需要两个字符。"; return; }
  connection?.createCharacter(name, job);
});

function wireConnection(client) {
  client.addEventListener("state", event => {
    const labels = {
      connecting:"连接中…", registering:"正在创建游戏账号…", connected:"正在登录…", "selecting-server":"正在选择服务器…",
      reconnecting:"正在进入游戏服务器…", characters:"请选择角色", "loading-game":"正在进入游戏…",
      playing:"已连接", disconnected:"连接已断开",
    };
    connectionState.textContent = labels[event.detail] || event.detail;
    if (event.detail === "characters") { loginButton.hidden = true; showCharacters(); }
    if (event.detail === "disconnected") {
      if (!loginScreen.classList.contains("hidden")) {
        loginButton.hidden = false;
        setLoginBusy(false);
        connection = null;
      } else if (!characterScreen.classList.contains("hidden")) {
        // 断线后角色按钮已无法发送请求；回到登录入口，避免让玩家卡在失效列表里。
        characterError.textContent = "与游戏服务器的连接已断开，请重新登录。";
        characterScreen.classList.add("hidden");
        loginScreen.classList.remove("hidden");
        loginButton.hidden = false;
        setLoginBusy(false);
        connection = null;
      }
    }
    if (event.detail === "playing") {
      loginButton.hidden = true;
      gameReady = true;
      gameScreen.classList.remove("hidden");
      characterScreen.classList.add("hidden");
      loginScreen.classList.add("hidden");
    }
  });
  client.addEventListener("error-message", event => {
    if (characterScreen.classList.contains("hidden")) {
      loginError.textContent = event.detail;
      if (event.detail === "无法连接游戏服务器，请稍后重试。" || event.detail === "与游戏服务器的连接已断开。") {
        loginButton.hidden = false;
        setLoginBusy(false);
        connection = null;
      }
    }
    else characterError.textContent = event.detail;
  });
  client.addEventListener("characters", event => renderCharacters(event.detail));
  client.addEventListener("map", async event => {
    mapLoadState = "loading";
    gameStatus.textContent = `正在加载地图 ${event.detail.name}…`;
    try {
      if (!catalog) catalog = new AssetCatalog(assetBaseUrl);
      if (!renderer) renderer = new MapRenderer(canvas, gameStatus, catalog);
      await renderer.loadMap(event.detail.name, event.detail.x, event.detail.y);
      if (client.player) renderer.setPlayer(client.player);
      mapLoadState = "ready";
    } catch (error) {
      mapLoadState = "error";
      gameStatus.textContent = `地图加载失败：${error.message}`;
      console.error("[Mir2] 地图资源加载失败", error);
    }
  });
  client.addEventListener("logon", event => {
    if (renderer) { renderer.setPlayer(event.detail); renderer.start(); }
  });
  client.addEventListener("message", event => {
    const {message, bodyBytes} = event.detail;
    if (!renderer || !connection?.player) return;
    const id = message.ident;
    if (id === 28) {
      connection.player.x = message.param; connection.player.y = message.tag;
      connection.player.direction = message.series & 0xff;
      renderer.setPlayer(connection.player);
      gameStatus.textContent = "移动被阻挡";
      clearTimeout(blockedStatusTimer);
      blockedStatusTimer = setTimeout(() => {
        blockedStatusTimer = 0;
        if (gameReady && gameStatus.textContent === "移动被阻挡") gameStatus.textContent = connection?.map || "游戏中";
      }, 1500);
      return;
    }
    if (id === 11 && message.recog === connection.player.id) {
      // 服务端回显自己的实际坐标，避免本地预测和服务端限速/碰撞结果逐步偏离。
      connection.player.x = message.param; connection.player.y = message.tag;
      connection.player.direction = message.series & 0xff;
      renderer.setPlayer(connection.player);
      return;
    }
    if (id === 30 || id === 29) {
      renderer.removeActor(message.recog);
      return;
    }
    if (id === 41) {
      renderer.updateActorFeature(message.recog, bodyBytes);
      return;
    }
    if ([10, 11, 13, 14, 15, 16, 17, 18, 19, 24, 25, 26, 27, 32, 34].includes(id)) {
      if (message.recog === connection.player.id) return;
      renderer.updateActorFromMessage(message, bodyBytes);
    }
  });
  client.addEventListener("ability", event => {
    if (mapLoadState === "loading" || mapLoadState === "error") return;
    const bytes = event.detail.bodyBytes;
    if (bytes?.length >= 30) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const level = view.getUint16(0, true);
      const hp = view.getUint16(22, true), maxHp = view.getUint16(24, true);
      const mp = view.getUint16(26, true), maxMp = view.getUint16(28, true);
      gameStatus.textContent = `等级 ${level} · HP ${hp}/${maxHp} · MP ${mp}/${maxMp}`;
    }
  });
  client.addEventListener("system-message", event => {
    if (mapLoadState === "loading" || mapLoadState === "error") return;
    gameStatus.textContent = event.detail || "服务器消息";
    setTimeout(() => { if (gameReady) gameStatus.textContent = connection?.map || "游戏中"; }, 4000);
  });
  client.addEventListener("notice", event => {
    if (event.detail && mapLoadState !== "loading" && mapLoadState !== "error") gameStatus.textContent = event.detail;
  });
}

function showCharacters() {
  loginScreen.classList.add("hidden");
  characterScreen.classList.remove("hidden");
  gameScreen.classList.add("hidden");
}

function renderCharacters(characters) {
  characterList.replaceChildren();
  if (!characters.length) {
    const empty = document.createElement("p"); empty.className = "hint"; empty.textContent = "还没有角色，请创建一个角色开始游戏。"; characterList.append(empty);
    return;
  }
  for (const character of characters) {
    const row = document.createElement("div"); row.className = "character-row";
    const detail = document.createElement("div");
    const name = document.createElement("strong"); name.textContent = character.name;
    const meta = document.createElement("small"); meta.textContent = `等级 ${character.level} · ${["战士","法师","道士"][character.job] || "冒险者"}`;
    detail.append(name, document.createElement("br"), meta);
    const button = document.createElement("button"); button.type = "button"; button.textContent = "进入游戏";
    button.addEventListener("click", () => { characterError.textContent = ""; connection?.selectCharacter(character.name); });
    row.append(detail, button); characterList.append(row);
  }
}

const directionKeys = new Map([
  ["ArrowUp",0],["e",1],["ArrowRight",2],["c",3],["ArrowDown",4],["z",5],["ArrowLeft",6],["q",7],
  ["w",0],["d",2],["s",4],["a",6],
]);
const movementInput = new MovementRepeater(direction => {
  if (!gameReady || !connection || !renderer?.moveLocal(direction)) return false;
  clearBlockedMovementStatus();
  connection.move(direction);
  return true;
});
window.addEventListener("keydown", event => {
  if (!gameReady || !connection) return;
  if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  if (directionKeys.has(key)) {
    event.preventDefault();
    if (!event.repeat) movementInput.press(event.code || key, directionKeys.get(key));
  } else if (event.code === "Space") {
    event.preventDefault();
    if (!event.repeat) { renderer?.setAction("attack"); connection.attack(); }
  } else if (event.key === "Escape") {
    movementInput.releaseAll();
    connection.close(); renderer?.stop(); gameReady = false;
    gameScreen.classList.add("hidden"); loginScreen.classList.remove("hidden");
  }
});
window.addEventListener("keyup", event => movementInput.release(event.code || event.key));
window.addEventListener("blur", () => movementInput.releaseAll());
document.addEventListener("visibilitychange", () => {
  if (document.hidden) movementInput.releaseAll();
});

document.querySelectorAll("[data-direction]").forEach(button => button.addEventListener("pointerdown", event => {
  event.preventDefault();
  button.setPointerCapture?.(event.pointerId);
  movementInput.press(`touch-${event.pointerId}`, Number(button.dataset.direction));
}));
document.querySelectorAll("[data-direction]").forEach(button => {
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
    button.addEventListener(type, event => movementInput.release(`touch-${event.pointerId}`));
  }
});
document.querySelector("#touch-attack").addEventListener("pointerdown", event => {
  event.preventDefault(); renderer?.setAction("attack"); connection?.attack();
});

window.addEventListener("pagehide", () => {
  movementInput.releaseAll();
  if (blockedStatusTimer) clearTimeout(blockedStatusTimer);
  blockedStatusTimer = 0;
  renderer?.stop();
  connection?.close();
});
