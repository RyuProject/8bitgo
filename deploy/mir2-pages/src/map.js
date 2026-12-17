const HEADER_SIZE = 52;

function readMapHeader(file, headerBytes) {
  const header = new DataView(headerBytes.buffer, headerBytes.byteOffset, headerBytes.byteLength);
  const width = header.getUint16(0, true), height = header.getUint16(2, true);
  const total = width * height;
  if (!width || !height || total > 4_000_000) throw new Error(`地图尺寸无效：${width}×${height}`);
  const fileLength = file.length;
  if (!Number.isSafeInteger(fileLength) || fileLength < HEADER_SIZE + total * 12 || fileLength > 16 * 1024 * 1024) throw new Error("地图文件大小无效");
  const cellSize = (fileLength - HEADER_SIZE) / total;
  if (!Number.isInteger(cellSize) || cellSize < 12 || cellSize > 64) throw new Error("地图格子格式不受支持");
  return {header, width, height, total, cellSize};
}

function makeCellReader(rawCells, loaded, width, height, cellSize) {
  const view = new DataView(rawCells.buffer, rawCells.byteOffset, rawCells.byteLength);
  const cached = new Map();
  return (x, y) => {
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= width || y >= height) return undefined;
    const rowIndex = y * width + x;
    // 重绘会反复读取同一可视区；命中时不改 Map 顺序，避免每格每帧都删除并重插入。
    const cachedCell = cached.get(rowIndex);
    if (cachedCell) return cachedCell;
    const sourceIndex = x * height + y;
    if (!loaded[sourceIndex]) return undefined;
    const offset = sourceIndex * cellSize;
    const bk = view.getUint16(offset, true), mid = view.getUint16(offset + 2, true), fr = view.getUint16(offset + 4, true);
    const cell = {
      back:(bk & 0x7fff) - 1, middle:(mid & 0x7fff) - 1, front:(fr & 0x7fff) - 1,
      blocked:Boolean(bk & 0x8000) || Boolean(fr & 0x8000),
      door:rawCells[offset + 6], doorOffset:rawCells[offset + 7],
      aniFrame:rawCells[offset + 8], aniTick:rawCells[offset + 9], area:rawCells[offset + 10], light:rawCells[offset + 11],
    };
    cached.set(rowIndex, cell);
    // FIFO 上限避免玩家漫游整图后保留过多单元对象，同时让绘制热路径只做一次 Map 查询。
    while (cached.size > 8192) cached.delete(cached.keys().next().value);
    return cell;
  };
}

export async function parseMapProgressive(file, {spawnX = 0, visibleColumns = 40} = {}) {
  const headerBytes = await file.read(0, HEADER_SIZE);
  const {header, width, height, total, cellSize} = readMapHeader(file, headerBytes);
  const rawCells = new Uint8Array(total * cellSize);
  const loaded = new Uint8Array(total);
  const loadedColumns = new Uint8Array(width);
  const span = Math.max(1, Math.min(width, Math.floor(visibleColumns) || 40));
  const firstColumn = Math.max(0, Math.min(width - span, Math.floor(spawnX - span / 2)));
  const firstCell = firstColumn * height;
  const initialCellCount = span * height;
  const initialBytes = await file.read(HEADER_SIZE + firstCell * cellSize, initialCellCount * cellSize);
  if (initialBytes.byteLength !== initialCellCount * cellSize) throw new Error("地图出生点附近数据不完整");
  rawCells.set(initialBytes, firstCell * cellSize);
  loaded.fill(1, firstCell, firstCell + initialCellCount);
  loadedColumns.fill(1, firstColumn, firstColumn + span);

  const pendingColumnLoads = new Map();
  const map = {
    width, height, cellSize, titleLength:header.getUint8(4),
    cellAt:makeCellReader(rawCells, loaded, width, height, cellSize),
    ensureColumns(firstColumn, columnCount) {
      const start = Math.max(0, Math.min(width, Math.floor(firstColumn)));
      const end = Math.max(start, Math.min(width, start + Math.max(0, Math.floor(columnCount))));
      if (end <= start) return Promise.resolve(map);
      let allLoaded = true;
      for (let x = start; x < end; x++) {
        if (!loadedColumns[x]) { allLoaded = false; break; }
      }
      if (allLoaded) return Promise.resolve(map);
      const key = `${start}:${end}`;
      if (pendingColumnLoads.has(key)) return pendingColumnLoads.get(key);
      const offset = HEADER_SIZE + start * height * cellSize;
      const length = (end - start) * height * cellSize;
      const loading = Promise.resolve(file.read(offset, length)).then(bytes => {
        if (bytes.byteLength !== length) throw new Error("附近地图数据不完整");
        const cellStart = start * height;
        rawCells.set(bytes, cellStart * cellSize);
        loaded.fill(1, cellStart, end * height);
        loadedColumns.fill(1, start, end);
        return map;
      }).finally(() => pendingColumnLoads.delete(key));
      pendingColumnLoads.set(key, loading);
      return loading;
    },
  };
  return map;
}

export async function parseMap(file) {
  const headerBytes = await file.read(0, HEADER_SIZE);
  const {header, width, height, total, cellSize} = readMapHeader(file, headerBytes);
  const bytes = await file.read(HEADER_SIZE, total * cellSize);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const cells = new Array(total);
  for (let col = 0; col < width; col++) {
    for (let row = 0; row < height; row++) {
      const offset = (col * height + row) * cellSize;
      const bk = view.getUint16(offset, true), mid = view.getUint16(offset + 2, true), fr = view.getUint16(offset + 4, true);
      cells[row * width + col] = {
        back: (bk & 0x7fff) - 1,
        middle: (mid & 0x7fff) - 1,
        front: (fr & 0x7fff) - 1,
        blocked: Boolean(bk & 0x8000) || Boolean(fr & 0x8000),
        door: bytes[offset + 6], doorOffset: bytes[offset + 7],
        aniFrame: bytes[offset + 8], aniTick: bytes[offset + 9], area: bytes[offset + 10], light: bytes[offset + 11],
      };
    }
  }
  return {width, height, cellSize, cells, titleLength:header.getUint8(4)};
}
