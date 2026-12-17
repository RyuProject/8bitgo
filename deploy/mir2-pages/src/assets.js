const CHUNK_SIZE = 256 * 1024;
const MAP_CHUNK_SIZE = 1024 * 1024;
const MANIFEST_URL = getManifestUrl();

function getManifestUrl() {
  const moduleUrl = new URL(import.meta.url);
  const url = new URL("../manifest.json", moduleUrl);
  const version = moduleUrl.searchParams.get("v");
  if (version) url.searchParams.set("v", version);
  return url.toString();
}

async function readBoundedBody(response, maxBytes, overflowMessage) {
  const reader = response.body?.getReader?.();
  if (!reader) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) throw new Error(overflowMessage);
    return bytes;
  }

  // 代理若忽略 Range 且没带 Content-Length，边读边限长，防止把整张地图一次性拉进内存。
  const bytes = new Uint8Array(maxBytes);
  let size = 0;
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      if (size + value.byteLength > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(overflowMessage);
      }
      bytes.set(value, size);
      size += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return bytes.subarray(0, size);
}

export function decodeIndexedPixels(raw, palette, width, height, rowBytes, output = new Uint8ClampedArray(width * height * 4)) {
  for (let y = 0; y < height; y++) {
    const sourceRow = (height - 1 - y) * rowBytes;
    for (let x = 0; x < width; x++) {
      const source = raw[sourceRow + x] * 4, destination = (y * width + x) * 4;
      output[destination] = palette[source];
      output[destination + 1] = palette[source + 1];
      output[destination + 2] = palette[source + 2];
      output[destination + 3] = palette[source + 3];
    }
  }
  return output;
}

export function parseWilHeader(bytes) {
  if (bytes.byteLength < 57) throw new Error("WIL 文件头不完整");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const isILib = new TextDecoder().decode(bytes.subarray(0, 5)) === "#ILIB";
  const verFlag = view.getInt32(isILib ? 40 : 53, true);
  const count = view.getInt32(isILib ? 44 : 41, true);
  const colorCount = view.getInt32(isILib ? 48 : 45, true);
  const btVersion = isILib ? (verFlag === 0 ? 0 : 1) : (verFlag === 0 ? 1 : 0);
  const paletteOffset = isILib ? 56 : (verFlag === 0 ? 53 : 57);
  if (!Number.isInteger(count) || count < 1 || count > 100000) throw new Error(`WIL 图片数量无效：${count}`);
  return {isILib, count, colorCount, btVersion, paletteOffset};
}

export function parseWixHeader(bytes, btVersion, expectedCount) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const isILib = new TextDecoder().decode(bytes.subarray(0, 5)) === "#INDX";
  const countOffset = isILib ? 44 : 41;
  const indexOffset = isILib ? 48 : (btVersion === 1 ? 45 : 49);
  if (bytes.byteLength < indexOffset) throw new Error("WIX 文件头不完整");
  const count = view.getInt32(countOffset, true);
  if (count !== expectedCount) throw new Error(`WIX 索引数不匹配：${count}/${expectedCount}`);
  return {isILib, count, indexOffset};
}

export class RangeFile {
  constructor(url, {fetchImpl = globalThis.fetch.bind(globalThis), maxChunks = 8, chunkSize = CHUNK_SIZE, maxConcurrent = 6, timeoutMs = 20000} = {}) {
    this.url = url;
    this.fetchImpl = fetchImpl;
    this.maxChunks = maxChunks;
    this.chunkSize = chunkSize;
    this.maxConcurrent = maxConcurrent;
    this.timeoutMs = timeoutMs;
    this.chunks = new Map();
    this.inflight = new Map();
    this.length = null;
  }

  async read(offset, length) {
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || length > 16 * 1024 * 1024) {
      throw new Error("资源读取范围无效");
    }
    if (!length) return new Uint8Array();
    if (!Number.isSafeInteger(this.chunkSize) || this.chunkSize < 1 || !Number.isSafeInteger(this.maxConcurrent) || this.maxConcurrent < 1 || !Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1) {
      throw new Error("资源分段配置无效");
    }
    const first = Math.floor(offset / this.chunkSize), last = Math.floor((offset + length - 1) / this.chunkSize);
    const count = last - first + 1, chunks = new Array(count);
    let next = 0, failure = null;
    const workers = Array.from({length:Math.min(count, this.maxConcurrent)}, async () => {
      while (!failure) {
        const at = next++;
        if (at >= count) return;
        try { chunks[at] = await this.#chunk(first + at); }
        catch (error) { failure ||= error; }
      }
    });
    await Promise.all(workers);
    if (failure) throw failure;
    const pieces = [];
    for (let at = 0; at < count; at++) {
      const chunk = first + at, bytes = chunks[at];
      const start = at === 0 ? offset - chunk * this.chunkSize : 0;
      const end = at === count - 1 ? (offset + length - chunk * this.chunkSize) : bytes.length;
      if (start >= bytes.length || end > bytes.length) throw new Error(`资源文件被截断：${this.url}`);
      pieces.push(bytes.subarray(start, end));
    }
    const out = new Uint8Array(length);
    let at = 0;
    for (const piece of pieces) { out.set(piece, at); at += piece.length; }
    return out;
  }

  async #chunk(index) {
    if (this.chunks.has(index)) {
      const item = this.chunks.get(index);
      this.chunks.delete(index); this.chunks.set(index, item);
      return item;
    }
    if (this.inflight.has(index)) return this.inflight.get(index);
    const promise = this.#fetchChunk(index).finally(() => this.inflight.delete(index));
    this.inflight.set(index, promise);
    return promise;
  }

  async #fetchChunk(index) {
    const start = index * this.chunkSize, end = start + this.chunkSize - 1;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(this.url, {
        headers:{Range:`bytes=${start}-${end}`}, mode:"cors", credentials:"omit", signal:controller.signal,
      });
      if (!(response.status === 200 || response.status === 206)) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`资源请求失败（${response.status}）：${this.url}`);
      }
      if (response.status === 200 && start > 0) {
        await response.body?.cancel().catch(() => {});
        throw new Error("资源域没有启用 Range 分段读取");
      }
      if (response.status === 200) {
        const contentLength = Number(response.headers.get("content-length"));
        if (Number.isSafeInteger(contentLength) && contentLength > this.chunkSize) {
          await response.body?.cancel().catch(() => {});
          throw new Error("资源域没有启用 Range 分段读取");
        }
      }

      let contentRange = null;
      if (response.status === 206) {
        contentRange = response.headers.get("content-range") || "";
        const match = contentRange.match(/^bytes (\d+)-(\d+)\/(\d+|\*)$/i);
        if (!match || Number(match[1]) !== start || Number(match[2]) < start || Number(match[2]) > end) {
          await response.body?.cancel().catch(() => {});
          throw new Error("资源域返回了错误的分段范围");
        }
      }

      const overflowMessage = response.status === 200 ? "资源域没有启用 Range 分段读取" : "资源域返回了超出分段范围的数据";
      const bytes = await readBoundedBody(response, this.chunkSize, overflowMessage);
      if (response.status === 206) {
        const match = contentRange.match(/^bytes (\d+)-(\d+)\/(\d+|\*)$/i);
        const expectedLength = Number(match[2]) - Number(match[1]) + 1;
        if (bytes.byteLength !== expectedLength) throw new Error("资源域返回了不完整的分段数据");
        const total = Number(match[3]);
        if (Number.isSafeInteger(total)) this.length = total;
      } else {
        this.length = bytes.length;
      }
      this.chunks.set(index, bytes);
      while (this.chunks.size > this.maxChunks) this.chunks.delete(this.chunks.keys().next().value);
      return bytes;
    } catch (error) {
      if (controller.signal.aborted) throw new Error(`资源请求超时（${this.timeoutMs}ms）：${this.url}`);
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }
}

export class AssetCatalog {
  constructor(baseUrl, manifestUrl = MANIFEST_URL) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.manifestUrl = manifestUrl;
    this.manifest = null;
    this.wils = new Map();
  }

  async loadManifest() {
    if (this.manifest) return this.manifest;
    const response = await globalThis.fetch(this.manifestUrl, {mode:"cors", credentials:"omit", signal:AbortSignal.timeout(15000)});
    if (!response.ok) throw new Error(`资源目录加载失败（${response.status}）`);
    this.manifest = await response.json();
    return this.manifest;
  }

  async resolveMap(name) {
    const manifest = await this.loadManifest();
    const key = name.toLowerCase().endsWith(".map") ? name.toLowerCase() : `${name.toLowerCase()}.map`;
    const file = manifest.maps?.[key];
    if (!file) throw new Error(`资源包中没有地图 ${name}`);
    // 大地图约 6 MiB；用更大的分片并受控并发，避免几十次跨境 Range 往返串行排队。
    return new RangeFile(`${this.baseUrl}/Map/${encodeURIComponent(file)}`, {chunkSize:MAP_CHUNK_SIZE, maxConcurrent:6});
  }

  async resolveWil(name) {
    const manifest = await this.loadManifest();
    const file = manifest.data?.[name.toLowerCase()];
    if (!file) return null;
    if (!this.wils.has(file)) this.wils.set(file, WilFile.open(`${this.baseUrl}/Data/${encodeURIComponent(file)}`, this));
    return this.wils.get(file);
  }

  async dataFileCandidates(name) {
    const manifest = await this.loadManifest();
    const exact = manifest.data?.[name.toLowerCase()];
    return exact ? `${this.baseUrl}/Data/${encodeURIComponent(exact)}` : null;
  }
}

export class WilFile {
  static async open(url, catalog) {
    const wil = new WilFile(url, catalog);
    await wil.#init();
    return wil;
  }

  constructor(url, catalog) {
    this.url = url;
    this.catalog = catalog;
    this.range = new RangeFile(url, {maxChunks:6});
    this.images = new Map();
    this.imageInflight = new Map();
  }

  async #init() {
    const header = await this.range.read(0, 57);
    const meta = parseWilHeader(header);
    this.count = meta.count;
    this.btVersion = meta.btVersion;
    this.colorCount = meta.colorCount;
    const paletteBytes = await this.range.read(meta.paletteOffset, 1024);
    this.palette = new Uint8Array(256 * 4);
    for (let i = 0; i < 256; i++) {
      this.palette[i*4] = paletteBytes[i*4+2];
      this.palette[i*4+1] = paletteBytes[i*4+1];
      this.palette[i*4+2] = paletteBytes[i*4];
      this.palette[i*4+3] = i === 0 ? 0 : 255;
    }
    const name = decodeURIComponent(this.url.split("/").pop());
    const stem = name.slice(0, name.lastIndexOf("."));
    const wixUrl = await this.#findWix(stem);
    if (!wixUrl) throw new Error(`找不到 ${stem} 的索引文件`);
    this.wix = new RangeFile(wixUrl, {maxChunks:4});
    const wixHeader = await this.wix.read(0, 49);
    const wixMeta = parseWixHeader(wixHeader, this.btVersion, this.count);
    const indexBytes = await this.wix.read(wixMeta.indexOffset, this.count * 4);
    const indexView = new DataView(indexBytes.buffer, indexBytes.byteOffset, indexBytes.byteLength);
    this.offsets = new Int32Array(this.count);
    for (let i = 0; i < this.count; i++) this.offsets[i] = indexView.getInt32(i * 4, true);
  }

  async #findWix(stem) {
    const lower = await this.catalog.dataFileCandidates(`${stem}.wix`);
    return lower || this.catalog.dataFileCandidates(`${stem}.WIX`);
  }

  async image(index) {
    if (!Number.isInteger(index) || index < 0 || index >= this.count) return null;
    if (this.images.has(index)) {
      const cached = this.images.get(index); this.images.delete(index); this.images.set(index, cached); return cached;
    }
    if (this.imageInflight.has(index)) return this.imageInflight.get(index);
    const loading = this.#decodeImage(index).finally(() => this.imageInflight.delete(index));
    this.imageInflight.set(index, loading);
    return loading;
  }

  async #decodeImage(index) {
    const offset = this.offsets[index];
    if (offset <= 0) return null;
    const headSize = this.btVersion === 0 ? 12 : 8;
    const head = await this.range.read(offset, headSize);
    const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
    const width = view.getInt16(0, true), height = view.getInt16(2, true), hotX = view.getInt16(4, true), hotY = view.getInt16(6, true);
    if (width < 1 || height < 1 || width > 4096 || height > 4096) return null;
    const bytesPerPixel = this.colorCount > 256 ? 2 : 1;
    const rowBytes = Math.ceil(width * bytesPerPixel / 4) * 4;
    const raw = await this.range.read(offset + headSize, rowBytes * height);
    const canvas = document.createElement("canvas"); canvas.width = width; canvas.height = height;
    const ctx = canvas.getContext("2d");
    const pixels = ctx.createImageData(width, height);
    if (bytesPerPixel === 1) decodeIndexedPixels(raw, this.palette, width, height, rowBytes, pixels.data);
    else {
      for (let y = 0; y < height; y++) {
        const sourceRow = (height - 1 - y) * rowBytes;
        for (let x = 0; x < width; x++) {
          const dst = (y * width + x) * 4;
          const value = raw[sourceRow + x * 2] | (raw[sourceRow + x * 2 + 1] << 8);
          if (value) { pixels.data[dst] = ((value >>> 11) & 0x1f) << 3; pixels.data[dst+1] = ((value >>> 5) & 0x3f) << 2; pixels.data[dst+2] = (value & 0x1f) << 3; pixels.data[dst+3] = 255; }
        }
      }
    }
    ctx.putImageData(pixels, 0, 0);
    const image = {canvas, width, height, hotX, hotY};
    this.images.set(index, image);
    while (this.images.size > 256) this.images.delete(this.images.keys().next().value);
    return image;
  }
}
