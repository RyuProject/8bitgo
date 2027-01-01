/*
  PPSSPP 资源包的后台部分（由 refresh-ppsspp-split-assets-v42.mjs 注入 host.js）。

  19.4MB（br 9.2MB）的资源包里，开机只用得到约 2.6MB；字体（br 4.9MB）和 VFPU 查找表只有部分游戏用，且都在开机之后。
  开机包之外的文件先建成「大小正确、内容未到」的占位，内容到了再填进去：
    - 核心开机会 stat 字体文件来判断资源目录在不在，所以占位必须存在、大小正确；
    - 核心线程打开占位文件时，胶水里的 pspAwaitLateAsset 会停在共享状态上等，不会读到空内容，也不会当成缺失；
    - 下载彻底失败就删掉占位，核心按文件缺失处理（它自己有兜底），不让游戏一直等。
  共享状态每包两个 int32：[0 未到 / 1 已到 / 2 失败, 是否有线程在等]。
*/
const createLateAssets = ({ manifest, load, warn = () => {}, pollMs = 100 }) => {
  const state = new Int32Array(new SharedArrayBuffer(manifest.packs.length * 8))
  const files = {}
  const started = new Set()
  const nodes = new Map()
  let fs = null
  let poll = 0
  manifest.packs.forEach((pack, index) => { for (const [path] of pack.files) files[path] = index })

  const settle = (index, value) => {
    Atomics.store(state, index * 2, value)
    Atomics.notify(state, index * 2)
  }
  const start = async (index) => {
    if (started.has(index)) return
    started.add(index)
    const pack = manifest.packs[index]
    try {
      const bytes = new Uint8Array(await load(pack))
      for (const [path, from, to] of pack.files) {
        const node = nodes.get(path)
        node.contents = bytes.subarray(from, to)
        node.usedBytes = to - from
      }
      settle(index, 1)
    } catch (error) {
      warn(pack.name, error)
      for (const [path] of pack.files) { try { fs.unlink(manifest.root + path) } catch { /* 已经不在 */ } }
      settle(index, 2)
    }
  }
  return {
    /** 随 pthread 启动消息下发给每个核心线程 */
    shared: { state: state.buffer, root: manifest.root, files },
    /** main 启动前建占位，并开始留意有没有线程在等 */
    install(target) {
      fs = target
      for (const pack of manifest.packs) for (const [path, from, to] of pack.files) {
        const full = manifest.root + path
        fs.createDataFile(full, null, new Uint8Array(0), true, true, true)
        const node = fs.lookupPath(full).node
        node.usedBytes = to - from
        nodes.set(path, node)
      }
      poll = setInterval(() => {
        manifest.packs.forEach((_, index) => { if (Atomics.load(state, index * 2 + 1)) void start(index) })
        if (started.size === manifest.packs.length) clearInterval(poll)
      }, pollMs)
    },
    start(name) {
      const index = manifest.packs.findIndex((pack) => pack.id === name)
      return index < 0 ? Promise.resolve() : start(index)
    },
    dispose() { clearInterval(poll) },
  }
}
