/**
 * 给锁定的 jsnes 3.0.0 补本站唯一需要的 C&E G0151-1 mapper。
 *
 * 不直接编辑 node_modules 并假设它会保留：安装、测试与构建都重新核对版本和锚点；
 * 上游目录结构一变就失败关闭，避免 mapper 清单误报为支持、实际仍让玩家开局失败。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const packageFile = fileURLToPath(new URL('../node_modules/jsnes/package.json', import.meta.url))
const registryFile = fileURLToPath(new URL('../node_modules/jsnes/src/mappers/index.js', import.meta.url))
const mapperFile = fileURLToPath(new URL('../node_modules/jsnes/src/mappers/mapper246.js', import.meta.url))

if (!existsSync(packageFile) || !existsSync(registryFile)) {
  throw new Error('找不到 jsnes 源码；请先安装项目依赖')
}

const jsnesPackage = JSON.parse(readFileSync(packageFile, 'utf8'))
if (jsnesPackage.name !== 'jsnes' || jsnesPackage.version !== '3.0.0') {
  throw new Error(`mapper246 补丁只审过 jsnes 3.0.0，当前是 ${jsnesPackage.name}@${jsnesPackage.version}`)
}

const source = `import Mapper0 from "./mapper0.js";

// C&E G0151-1：四组 8 KiB PRG、四组 2 KiB CHR，$6800-$6FFF 是板载 RAM。
// mapper 246 只被《封神榜：伏魔三太子》使用；这里保留 8 KiB bank 编号，
// 否则 $FFE4 等向量读取无法临时把 PRG A17 拉高。
class Mapper246 extends Mapper0 {
  static mapperName = "G0151-1";

  constructor(nes) {
    super(nes);
    // 74LS670 输出上电为高；游戏启动后会明确写入运行所需的 PRG / CHR bank。
    this.prgBanks = [0xff, 0xff, 0xff, 0xff];
    this.chrBanks = [0xff, 0xff, 0xff, 0xff];
  }

  mapPrgBank(slot, value) {
    this.prgBanks[slot] = value & 0xff;
    this.load8kRomBank(value & 0x3f, 0x8000 + slot * 0x2000);
  }

  mapChrBank(slot, value) {
    this.chrBanks[slot] = value & 0xff;
    this.load2kVromBank(value, slot * 0x0800);
  }

  loadROM() {
    if (!this.nes.rom.valid || this.nes.rom.romCount < 1 || this.nes.rom.vromCount < 1) {
      throw new Error("G0151-1: Invalid ROM! Mapper 246 requires PRG-ROM and CHR-ROM.");
    }
    for (let slot = 0; slot < 4; slot++) this.mapPrgBank(slot, this.prgBanks[slot]);
    for (let slot = 0; slot < 4; slot++) this.mapChrBank(slot, this.chrBanks[slot]);
    this.nes.cpu.requestIrq(this.nes.cpu.IRQ_RESET);
  }

  write(address, value) {
    address &= 0xffff;
    value &= 0xff;
    if (address >= 0x6000 && address <= 0x6003) {
      this.mapPrgBank(address - 0x6000, value);
      return;
    }
    if (address >= 0x6004 && address <= 0x6007) {
      this.mapChrBank(address - 0x6004, value);
      return;
    }
    if (address >= 0x6800 && address <= 0x6fff) {
      this.nes.cpu.mem[address] = value;
      if (this.nes.rom.batteryRam) this.nes.opts.onBatteryRamWrite(address, value);
      return;
    }
    // $6008-$67FF 与 $7000-$7FFF 没有接到板载 RAM，不能沿用 Mapper0 的 8 KiB RAM。
    if (address >= 0x6000 && address < 0x8000) return;
    super.write(address, value);
  }

  load(address) {
    address &= 0xffff;
    if (address >= 0x6800 && address <= 0x6fff) return this.nes.cpu.mem[address];
    if (address >= 0x6000 && address < 0x8000) return this.nes.cpu.dataBus;

    // 板子在列出的向量读取周期把 PRG A17 拉高；只改这次读的 bank，不污染窗口映射。
    if (address >= 0xffe0 && (address & 0x04) !== 0) {
      const bankCount = this.nes.rom.romCount * 2;
      const bank8k = ((this.prgBanks[3] | 0x10) & 0x3f) % bankCount;
      const bank16k = Math.floor(bank8k / 2);
      const offset = (bank8k % 2) * 0x2000 + (address & 0x1fff);
      return this.nes.rom.rom[bank16k][offset];
    }
    return super.load(address);
  }

  // A17 的特殊读取要经过 mapper；普通 PRG 读取仍正确使用上述 bank-aware load()。
  readsPrgFromCpuMem() {
    return false;
  }

  toJSON() {
    return { ...super.toJSON(), prgBanks: this.prgBanks.slice(), chrBanks: this.chrBanks.slice() };
  }

  fromJSON(state) {
    super.fromJSON(state);
    if (!Array.isArray(state.prgBanks) || state.prgBanks.length !== 4 || !Array.isArray(state.chrBanks) || state.chrBanks.length !== 4) {
      throw new Error("G0151-1: Invalid mapper state.");
    }
    this.prgBanks = state.prgBanks.map((value) => value & 0xff);
    this.chrBanks = state.chrBanks.map((value) => value & 0xff);
  }
}

export default Mapper246;
`

let registry = readFileSync(registryFile, 'utf8')
const installedSource = existsSync(mapperFile) ? readFileSync(mapperFile, 'utf8') : ''
if (installedSource && installedSource !== source) {
  throw new Error('node_modules/jsnes/src/mappers/mapper246.js 与仓库补丁不一致；拒绝覆盖')
}

const importAnchor = 'import Mapper241 from "./mapper241.js";'
const entryAnchor = '  241: Mapper241,'
const mapperImport = 'import Mapper246 from "./mapper246.js";'
const mapperEntry = '  246: Mapper246,'
const hasImport = registry.includes(mapperImport)
const hasEntry = registry.includes(mapperEntry)
if (hasImport !== hasEntry) throw new Error('jsnes mapper 注册表只应用了一半的 mapper246 补丁')

if (!hasImport) {
  if (!registry.includes(importAnchor) || !registry.includes(entryAnchor)) {
    throw new Error('jsnes mapper 注册表锚点变化；拒绝猜测补丁位置')
  }
  registry = registry.replace(importAnchor, `${importAnchor}\n${mapperImport}`)
  registry = registry.replace(entryAnchor, `${entryAnchor}\n${mapperEntry}`)
}

if (!installedSource) writeFileSync(mapperFile, source)
if (!hasImport) writeFileSync(registryFile, registry)

console.log(hasImport && installedSource ? 'jsnes mapper246 已就位' : '已应用 jsnes mapper246 补丁')
