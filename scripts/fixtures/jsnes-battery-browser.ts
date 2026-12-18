/** 只在本机临时浏览器中运行，使用真正的 IndexedDB 和 jsnes 核心。 */
import { NES } from 'jsnes'
import { prepareJsnesBattery } from '../../src/emulator/jsnesBattery'
import { idbGet } from '../../src/lib/idb'
import { restoreJsnesState } from '../../src/emulator/jsnesState'

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message)
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
async function until(test: () => Promise<boolean>) {
  for (let i = 0; i < 100; i++) {
    if (await test()) return
    await sleep(25)
  }
  throw new Error('浏览器存档没有在时限内完成')
}
function rom(mapper: number) {
  const bytes = new Uint8Array(16 + 4 * 16384 + 8192)
  bytes.set([0x4e, 0x45, 0x53, 0x1a, 4, 1, (mapper << 4) | 2])
  for (let i = 0; i < 4; i++) {
    const offset = 16 + i * 16384
    bytes.set([0x4c, 0x00, 0xc0], offset)
    bytes.set([0x00, 0xc0], offset + 0x3ffc)
  }
  return bytes
}
async function open(mapper: number, id: string) {
  const bytes = rom(mapper)
  const issues: string[] = []
  const battery = await prepareJsnesBattery(bytes, mapper, id, undefined, (issue) => issues.push(issue))
  check(battery, '卡带存档未初始化')
  const nes = new NES({ onFrame: () => {}, onAudioSample: () => {} })
  nes.loadROM(bytes)
  battery.start(() => nes)
  return { battery, nes, issues }
}
async function run() {
  const key = 'jsnes-battery:v1:guest:browser-test'
  const [a, b] = await Promise.all([open(0, 'browser-test'), open(0, 'browser-test')])
  a.nes.mmap.write(0x6000, 17)
  a.battery.capture()
  await until(async () => (await idbGet(key))?.data[0] === 17)
  b.nes.mmap.write(0x6000, 29)
  b.battery.capture()
  await until(async () => b.issues.includes('local-conflict'))
  a.battery.stop()
  b.battery.stop()
  await sleep(100)
  check((await idbGet(key))?.data[0] === 17, '旧标签页覆盖了新存档')
  const reopened = await open(0, 'browser-test')
  check(reopened.nes.mmap.load(0x6000) === 17, '重新开局没有恢复卡带存档')
  reopened.nes.ppu.setMirroring(reopened.nes.rom.SINGLESCREEN_MIRRORING2)
  const state = JSON.parse(JSON.stringify(reopened.nes.toJSON()))
  reopened.nes.ppu.setMirroring(reopened.nes.rom.HORIZONTAL_MIRRORING)
  restoreJsnesState(reopened.nes, state)
  check(reopened.nes.ppu.vramMirrorTable[0x2000] === 0x2400, '即时存档没有恢复动态镜像')
  const imported = new Uint8Array(8192)
  imported[0] = 44
  check(await reopened.battery.importSave(imported), '真实数据库导入卡带档失败')
  const afterImport = await open(0, 'browser-test')
  check(afterImport.nes.mmap.load(0x6000) === 44, '重开后未使用导入的卡带档')
  const backups = await afterImport.battery.listBackups()
  const sessionBackup = backups.find((backup) => backup.id.includes(':session:'))
  check(sessionBackup, '冲突副本没有出现在恢复列表')
  const recovered = await afterImport.battery.readBackup(sessionBackup.id)
  check(recovered && recovered[0] === 29, '无法读取冲突副本')
  check(await afterImport.battery.importSave(recovered), '无法恢复冲突副本')
  const restored = await open(0, 'browser-test')
  check(restored.nes.mmap.load(0x6000) === 29, '重开后未使用冲突副本')
  restored.battery.stop()
  const mmc5 = await open(5, 'browser-mmc5')
  mmc5.nes.mmap.prgRam[0xf123] = 83
  mmc5.battery.stop()
  await until(async () => (await idbGet('jsnes-battery:v1:guest:browser-mmc5'))?.data[0xf123] === 83)
  const mmc5Again = await open(5, 'browser-mmc5')
  check(mmc5Again.nes.mmap.prgRam[0xf123] === 83, 'MMC5 分银行卡带档没有恢复')
  mmc5Again.battery.stop()
}
void run().then(
  () => fetch('/nes-save-smoke/result', { method: 'POST', body: JSON.stringify({ ok: true }) }),
  (error: unknown) => fetch('/nes-save-smoke/result', { method: 'POST', body: JSON.stringify({ ok: false, error: String(error) }) }),
)
