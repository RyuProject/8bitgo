import {encodeAccountRegistration, encodeMessage, encodeString, FrameScanner, makeClientFrame, parseFramePayload} from "./protocol.js?v=mir2-sso-20261214-r7";

const ID = {
  queryChr:100, newChr:101, selChr:103, selectServer:104,
  queryBag:81,
  protocol:2000, idPassword:2001, loginNoticeOK:1018,
  addNewUser:2002, newIdSuccess:504, newIdFail:505,
  turn:3010, walk:3011, hit:3014,
  idNotFound:502, passwordFail:503, queryChrReply:520, newChrOK:521,
  newChrFail:522, queryChrFail:527, passOK:529, selectServerOK:530,
  startPlay:525, logon:50, newMap:51, ability:52, sysMessage:100, sendNotice:658,
};

export class Mir2Connection extends EventTarget {
  constructor(url, version = 120040918) {
    super();
    this.url = url;
    this.version = version;
    this.sequence = {value:1};
    this.scanner = new FrameScanner();
    this.socket = null;
    this.account = "";
    this.password = "";
    this.character = "";
    this.certification = 0;
    this.switching = false;
    this.serverReauth = false;
    this.connectedOnce = false;
    this.selectedServer = "";
    this.closedByUser = false;
    this.player = null;
    this.map = "";
    this.registrationDisplayName = "";
    this.autoProvision = false;
    this.authAction = null;
    this.preconnecting = false;
    this.authenticationStarted = false;
    this.authenticationRetryCount = 0;
    this.pendingAuthenticationFailure = "连接游戏服务器失败，请检查网络后重试。";
    this.responseTimer = 0;
    this.responseExpected = false;
  }

  connect(account, password) {
    this.account = account;
    this.password = password;
    this.authenticationRetryCount = 0;
    this.#authenticate("login");
  }

  register(account, password, displayName) {
    this.account = account;
    this.password = password;
    this.registrationDisplayName = displayName;
    this.authenticationRetryCount = 0;
    this.#authenticate("register");
  }

  bootstrap(account, password) {
    this.account = account;
    this.password = password;
    this.registrationDisplayName = "8BitGo玩家";
    this.autoProvision = true;
    this.authenticationRetryCount = 0;
    this.#authenticate("register");
  }

  preconnect() {
    if (this.socket && [WebSocket.CONNECTING, WebSocket.OPEN].includes(this.socket.readyState)) return this.socket;
    this.closedByUser = false;
    this.authAction = null;
    this.preconnecting = true;
    this.authenticationStarted = false;
    this.authenticationRetryCount = 0;
    this.pendingAuthenticationFailure = "连接游戏服务器失败，请检查网络后重试。";
    this.responseExpected = false;
    this.#open();
    return this.socket;
  }

  #authenticate(action) {
    this.closedByUser = false;
    this.preconnecting = false;
    this.authAction = action;
    this.responseExpected = true;
    const socket = this.socket;
    if (socket?.readyState === WebSocket.OPEN) {
      this.#sendAuthentication(socket);
      return;
    }
    if (socket?.readyState === WebSocket.CONNECTING) {
      this.#armResponseTimeout(socket);
      return;
    }
    this.#open(action);
  }

  #open(action = null) {
    clearTimeout(this.responseTimer);
    this.authAction = action;
    this.responseExpected = Boolean(action);
    this.pendingAuthenticationFailure = "连接游戏服务器失败，请检查网络后重试。";
    const socket = new WebSocket(this.url);
    this.socket = socket;
    this.sequence.value = 1;
    this.scanner.reset();
    this.#state("connecting");
    if (action) this.#armResponseTimeout(socket);
    socket.addEventListener("open", () => {
      if (socket !== this.socket) return;
      this.connectedOnce = true;
      this.#state("connected");
      this.send(ID.protocol, {recog:this.version});
      if (this.authAction) this.#sendAuthentication(socket);
      this.switching = false;
    });
    socket.addEventListener("message", event => {
      if (socket !== this.socket || typeof event.data !== "string") return;
      this.#armResponseTimeout(socket);
      try {
        for (const payload of this.scanner.feed(event.data, {onKeepalive:() => this.#write("*")})) {
          const parsed = parseFramePayload(payload);
          if (parsed) this.#handle(parsed);
        }
      } catch (error) { this.#error(error.message); this.close(); }
    });
    socket.addEventListener("error", () => {
      if (socket !== this.socket) return;
      if (!this.authenticationStarted && this.authAction) {
        this.pendingAuthenticationFailure = "无法连接游戏服务器，请检查网络后重试。";
        socket.close();
        return;
      }
      if (this.preconnecting && !this.authAction && !this.authenticationStarted) {
        socket.close();
        return;
      }
      this.#error("无法连接游戏服务器，请检查网络后重试。");
      socket.close();
    });
    socket.addEventListener("close", () => {
      if (socket !== this.socket || this.closedByUser) return;
      clearTimeout(this.responseTimer);
      this.responseTimer = 0;
      if (this.preconnecting && !this.authAction && !this.authenticationStarted) {
        this.socket = null;
        this.preconnecting = false;
        return;
      }
      if (!this.authenticationStarted && this.authAction) {
        this.#retryPendingAuthentication(socket);
        return;
      }
      if (this.switching) {
        this.#open("login");
        return;
      }
      this.#state("disconnected");
      if (this.authenticationStarted) this.#error("与游戏服务器的连接已断开。");
    });
  }

  #sendAuthentication(socket) {
    if (socket !== this.socket || socket.readyState !== WebSocket.OPEN || !this.authAction) return;
    const action = this.authAction;
    this.authAction = null;
    this.preconnecting = false;
    this.authenticationStarted = true;
    this.responseExpected = true;
    this.#armResponseTimeout(socket);
    if (action === "login") this.send(ID.idPassword, {}, `${this.account}/${this.password}`);
    else if (action === "register") {
      this.#state("registering");
      this.sendEncoded(ID.addNewUser, encodeAccountRegistration(this.account, this.password, this.registrationDisplayName));
    }
  }

  #retryPendingAuthentication(socket) {
    if (socket !== this.socket || this.authenticationStarted || !this.authAction) return;
    if (this.authenticationRetryCount < 1 && !this.closedByUser) {
      // OAuth 交换期间可能刚好遇到预连接断开；仅在尚未发送账号凭据时重连一次，避免重复注册请求。
      this.authenticationRetryCount += 1;
      this.#open(this.authAction);
      return;
    }
    const message = this.pendingAuthenticationFailure;
    this.authAction = null;
    this.responseExpected = false;
    this.#state("disconnected");
    this.#error(message);
  }

  send(ident, fields = {}, body = "") {
    const payload = encodeMessage({ident, ...fields}) + (body ? encodeString(body) : "");
    this.#write(makeClientFrame(payload, this.sequence));
  }

  sendRaw(text) { this.#write(makeClientFrame(encodeString(text), this.sequence)); }

  sendEncoded(ident, encodedBody) {
    this.#write(makeClientFrame(encodeMessage({ident}) + encodedBody, this.sequence));
  }

  #write(text) {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(text);
  }

  #handle({control, message, body, bodyBytes, rawBody}) {
    if (control) {
      this.dispatchEvent(new CustomEvent("control", {detail:control}));
      return;
    }
    switch (message.ident) {
      case ID.idNotFound: this.#error("游戏账号不存在。"); break;
      case ID.passwordFail: this.#error("账号或密码错误，请检查后重试。"); break;
      case ID.passOK:
        if (this.serverReauth) {
          this.send(ID.queryChr, {}, `${this.account}/${this.certification}`);
          this.serverReauth = false;
          this.#state("characters");
        } else {
          this.selectedServer = body.split("/")[0] || "Server";
          this.send(ID.selectServer, {}, this.selectedServer);
          this.#state("selecting-server");
        }
        break;
      case ID.selectServerOK: {
        const parts = body.split("/");
        if (parts.length < 3 || !/^\d+$/.test(parts[1]) || !/^-?\d+$/.test(parts[2])) {
          this.#error("服务器返回了无效的选服信息。");
          break;
        }
        // mirgo 当前使用单服；选服地址由固定 WebSocket 入口代理，浏览器不接受服务端任意目标地址。
        this.certification = Number(parts[2]);
        this.switching = true;
        this.serverReauth = true;
        this.#state("reconnecting");
        this.socket?.close(1000, "selecting game server");
        break;
      }
      case ID.queryChrReply:
        // 角色列表之后要等待玩家选择，服务端不会定时推送消息；不能把正常等待误判为登录超时。
        this.#clearResponseTimeout();
        this.responseExpected = false;
        this.dispatchEvent(new CustomEvent("characters", {detail:parseCharacters(body)}));
        this.#state("characters");
        break;
      case ID.queryChrFail:
        this.#clearResponseTimeout();
        this.responseExpected = false;
        this.dispatchEvent(new CustomEvent("characters", {detail:[]}));
        this.#state("characters");
        break;
      case ID.newChrOK:
        setTimeout(() => this.send(ID.queryChr, {}, `${this.account}/${this.certification}`), 1100);
        break;
      case ID.newIdSuccess:
        this.dispatchEvent(new CustomEvent("registered"));
        this.autoProvision = false;
        this.send(ID.idPassword, {}, `${this.account}/${this.password}`);
        break;
      case ID.newIdFail:
        if (this.autoProvision && message.recog === 0) {
          // 并发首次登录时，先完成注册的标签页会占用账号；确定性凭据让另一个标签页可安全续登。
          this.autoProvision = false;
          this.send(ID.idPassword, {}, `${this.account}/${this.password}`);
        } else {
          this.#error(message.recog === 0 ? "这个账号已经存在。" : message.recog === -2 ? "服务器暂时繁忙，请稍后重试。" : "账号或密码格式不符合要求，长度应为 3–10 位。");
        }
        break;
      case ID.newChrFail:
        this.#error(message.recog === 2 ? "角色名称已被使用。" : message.recog === 3 ? "该账号已达到角色数量上限。" : "角色创建失败，请更换名称后重试。");
        break;
      case ID.startPlay: {
        if (!this.character) { this.#error("未选择角色。"); break; }
        this.sendRaw(`**${this.account}/${this.character}/${this.certification}/${this.version}/9`);
        this.#state("loading-game");
        break;
      }
      case ID.sendNotice:
        this.dispatchEvent(new CustomEvent("notice", {detail:body}));
        this.send(ID.loginNoticeOK);
        break;
      case ID.newMap:
        this.map = body.replace(/\\/g, "/").split("/").pop();
        if (!/^[\w.-]+$/.test(this.map)) { this.#error("服务器返回的地图名称无效。"); break; }
        this.dispatchEvent(new CustomEvent("map", {detail:{name:this.map, x:message.recog, y:message.param, darkness:message.tag}}));
        break;
      case ID.logon:
        this.#clearResponseTimeout();
        {
          const view = bodyBytes.byteLength >= 4 ? new DataView(bodyBytes.buffer, bodyBytes.byteOffset, bodyBytes.byteLength) : null;
          const feature = view ? view.getUint32(0, true) : 0;
          this.player = {
            id:message.recog, x:message.param, y:message.tag, direction:message.series & 0xff,
            dress:(feature >>> 24) & 0xff, weapon:(feature >>> 8) & 0xff,
            hair:(feature >>> 16) & 0xff, sex:((feature >>> 16) & 0xff) % 2,
            job:bodyBytes.byteLength >= 12 ? view.getUint32(8, true) : 0,
            action:{kind:"stand", startedAt:performance.now()},
          };
        }
        this.dispatchEvent(new CustomEvent("logon", {detail:this.player}));
        this.#state("playing");
        this.send(ID.queryBag);
        break;
      case ID.ability:
        this.dispatchEvent(new CustomEvent("ability", {detail:{message, body, bodyBytes}}));
        break;
      case ID.sysMessage:
        this.dispatchEvent(new CustomEvent("system-message", {detail:body}));
        break;
      default:
        this.dispatchEvent(new CustomEvent("message", {detail:{message, body, bodyBytes, rawBody}}));
    }
  }

  selectCharacter(name) {
    this.character = name;
    this.responseExpected = true;
    this.#armResponseTimeout(this.socket);
    this.send(ID.selChr, {}, `${this.account}/${name}`);
  }

  createCharacter(name, job) {
    this.responseExpected = true;
    this.#armResponseTimeout(this.socket);
    this.send(ID.newChr, {}, `${this.account}/${name}/0/${job}/0`);
  }

  move(direction) {
    if (!this.player) return;
    this.player.direction = direction;
    this.player.action = {kind:"walk", startedAt:performance.now()};
    this.send(ID.walk, {param:direction});
  }

  attack() {
    if (!this.player) return;
    this.player.action = {kind:"attack", startedAt:performance.now()};
    this.send(ID.hit, {param:this.player.direction});
  }

  close() {
    this.closedByUser = true;
    this.switching = false;
    this.preconnecting = false;
    this.authAction = null;
    this.responseExpected = false;
    this.#clearResponseTimeout();
    this.socket?.close(1000, "user closed");
    this.#state("disconnected");
  }

  #clearResponseTimeout() {
    clearTimeout(this.responseTimer);
    this.responseTimer = 0;
  }

  #armResponseTimeout(socket) {
    if (!socket || socket !== this.socket || !this.responseExpected) return;
    clearTimeout(this.responseTimer);
    this.responseTimer = setTimeout(() => {
      if (socket !== this.socket || this.player) return;
      if (!this.authenticationStarted && this.authAction) {
        this.pendingAuthenticationFailure = "连接游戏服务器超时，请检查网络后重试。";
        socket.close();
        return;
      }
      this.#error(socket.readyState === WebSocket.OPEN
        ? "游戏登录服务响应超时，请重试。"
        : "连接游戏服务器超时，请检查网络后重试。");
      socket.close();
    }, 20000);
  }

  #state(state) { this.dispatchEvent(new CustomEvent("state", {detail:state})); }
  #error(message) { this.dispatchEvent(new CustomEvent("error-message", {detail:message})); }
}

function parseCharacters(body) {
  const parts = body.split("/");
  const characters = [];
  for (let i = 0; i + 4 < parts.length; i += 5) {
    let name = parts[i];
    if (!name) continue;
    const selected = name.startsWith("*");
    if (selected) name = name.slice(1);
    characters.push({name, job:Number(parts[i+1]) || 0, hair:Number(parts[i+2]) || 0, level:Number(parts[i+3]) || 1, sex:Number(parts[i+4]) || 0, selected});
  }
  return characters;
}
