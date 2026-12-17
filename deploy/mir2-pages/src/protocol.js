// 这里保持 Delphi 6Bit 字节顺序一致，不能替换为常见的 Base64。
const OFFSET = 0x3c;

export function encode6Bit(source) {
  const src = source instanceof Uint8Array ? source : new TextEncoder().encode(source);
  if (!src.length) return new Uint8Array();
  const out = new Uint8Array(Math.ceil(src.length * 4 / 3));
  let restBits = 0, rest = 0, pos = 0;
  for (const byte of src) {
    if (pos >= out.length) break;
    const made = (rest | (byte >>> (2 + restBits))) & 0x3f;
    rest = ((byte << (8 - (2 + restBits))) >>> 2) & 0x3f;
    restBits += 2;
    if (restBits < 6) out[pos++] = made + OFFSET;
    else {
      out[pos++] = made + OFFSET;
      if (pos < out.length) out[pos++] = rest + OFFSET;
      restBits = 0;
      rest = 0;
    }
  }
  if (restBits && pos < out.length) out[pos++] = rest + OFFSET;
  return out.subarray(0, pos);
}

export function decode6Bit(source) {
  const src = source instanceof Uint8Array ? source : new TextEncoder().encode(source);
  const out = new Uint8Array(src.length);
  const masks = [0, 0, 0xfc, 0xf8, 0xf0, 0xe0, 0xc0];
  let bitPos = 2, madeBits = 0, outPos = 0, temp = 0;
  for (const ch of src) {
    if (ch - OFFSET < 0) return new Uint8Array();
    const value = ch - OFFSET;
    if (outPos >= out.length) break;
    if (madeBits + 6 >= 8) {
      out[outPos++] = temp | ((value & 0x3f) >>> (6 - bitPos));
      madeBits = 0;
      if (bitPos < 6) bitPos += 2;
      else { bitPos = 2; continue; }
    }
    temp = (value << bitPos) & masks[bitPos];
    madeBits += 8 - bitPos;
  }
  return out.subarray(0, outPos);
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
export const encodeString = value => String.fromCharCode(...encode6Bit(encoder.encode(value)));
export const decodeString = value => decoder.decode(decode6Bit(value));

export function encodeAccountRegistration(account, password, displayName) {
  const entry = new Uint8Array(148), extra = new Uint8Array(143);
  const fields = [
    [11, account], [11, password], [21, displayName], [15, ""],
    [15, ""], [21, "8BitGo 游戏账号"], [13, "不适用"], [41, ""],
  ];
  let offset = 0;
  for (const [size, value] of fields) { putShortString(entry, offset, size, value); offset += size; }
  // 登录资料校验要求第二个安全问题非空；使用固定说明，避免收集真实个人资料。
  putShortString(extra, 0, 21, "未设置");
  const encodedEntry = encode6Bit(entry), encodedExtra = encode6Bit(extra);
  const joined = new Uint8Array(encodedEntry.length + encodedExtra.length);
  joined.set(encodedEntry); joined.set(encodedExtra, encodedEntry.length);
  return String.fromCharCode(...joined);
}

function putShortString(target, offset, size, value) {
  const bytes = encoder.encode(String(value));
  const length = Math.min(bytes.length, size - 1);
  target[offset] = length;
  target.set(bytes.subarray(0, length), offset + 1);
}

export function encodeMessage({recog = 0, ident, param = 0, tag = 0, series = 0}) {
  const bytes = new Uint8Array(12), view = new DataView(bytes.buffer);
  view.setInt32(0, recog, true); view.setUint16(4, ident, true);
  view.setUint16(6, param, true); view.setUint16(8, tag, true); view.setUint16(10, series, true);
  return String.fromCharCode(...encode6Bit(bytes));
}

export function decodeMessage(encoded) {
  if (encoded.length < 16) throw new Error("消息头长度不完整");
  const bytes = decode6Bit(encoded.slice(0, 16));
  if (bytes.length < 12) throw new Error("消息头解码失败");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {recog:view.getInt32(0,true), ident:view.getUint16(4,true), param:view.getUint16(6,true), tag:view.getUint16(8,true), series:view.getUint16(10,true)};
}

export function parseFramePayload(payload) {
  if (payload.startsWith("+")) return {control:payload};
  if (payload.length < 16) return null;
  const message = decodeMessage(payload.slice(0, 16));
  const rawBody = payload.slice(16);
  const bodyBytes = rawBody ? decode6Bit(rawBody) : new Uint8Array();
  return {message, body:decoder.decode(bodyBytes), bodyBytes, rawBody};
}

export class FrameScanner {
  #buffer = "";
  feed(chunk, {client = false, onKeepalive = () => {}} = {}) {
    this.#buffer += chunk;
    if (this.#buffer.length > 65536) throw new Error("网络消息超出缓冲区限制");
    let keep = "";
    for (const ch of this.#buffer) { if (ch === "*") onKeepalive(); else keep += ch; }
    this.#buffer = keep;
    const frames = [];
    while (this.#buffer.length > 2) {
      const start = this.#buffer.indexOf("#");
      if (start < 0) { this.#buffer = ""; break; }
      if (start) this.#buffer = this.#buffer.slice(start);
      const end = this.#buffer.indexOf("!", 1);
      if (end < 0) break;
      let payload = this.#buffer.slice(1, end);
      this.#buffer = this.#buffer.slice(end + 1);
      if (client && /^[0-9]/.test(payload)) payload = payload.slice(1);
      if (payload) frames.push(payload);
    }
    return frames;
  }
  reset() { this.#buffer = ""; }
}

export function makeClientFrame(payload, sequence) {
  const code = sequence.value;
  sequence.value = code >= 9 ? 1 : code + 1;
  return `#${code}${payload}!`;
}
