/*
 * 把 Terraria 首次安装的 OPFS 文件提交移出页面主线程。
 *
 * 游戏启动后会在 WASM 工作线程里读 OPFS；此 Worker 只在解包期间短暂拿每个文件的独占
 * 同步句柄，关闭后才报告成功，避免游戏读到半写入的素材。浏览器不支持时由页面退回
 * FileSystemWritableFileStream，不影响 Safari 等实现。
 */
let opfsRoot = null
const directoryCache = new Map()

async function directoryFor(parts) {
  let parent = opfsRoot
  let path = ''
  for (const part of parts) {
    path = path ? `${path}/${part}` : part
    let handle = directoryCache.get(path)
    if (!handle) {
      handle = parent.getDirectoryHandle(part, { create: true })
      directoryCache.set(path, handle)
    }
    parent = await handle
  }
  return parent
}

async function probe(root, name) {
  let access = null
  try {
    const file = await root.getFileHandle(name, { create: true })
    access = await file.createSyncAccessHandle()
    access.close()
    access = null
    await root.removeEntry(name)
    return { supported: true }
  } catch (error) {
    try { access?.close() } catch {}
    try { await root.removeEntry(name) } catch {}
    return { supported: false, error: `${error?.name || 'Error'}: ${error?.message || error}` }
  }
}

async function writeFile({ path, body }) {
  let access = null
  try {
    const parts = path.split('/')
    const name = parts.pop()
    const parent = await directoryFor(parts)
    const file = await parent.getFileHandle(name, { create: true })
    access = await file.createSyncAccessHandle()
    access.truncate(0)

    const reader = body.stream().getReader()
    let offset = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      let written = 0
      while (written < value.byteLength) {
        const count = access.write(value.subarray(written), { at: offset + written })
        if (!count) throw new Error('OPFS 同步句柄没有写入数据')
        written += count
      }
      offset += value.byteLength
    }

    if (offset !== body.size) throw new Error(`OPFS 写入长度不符：${offset}/${body.size}`)
    access.flush()
    access.close()
    access = null
    return offset
  } finally {
    try { access?.close() } catch {}
  }
}

self.onmessage = async ({ data }) => {
  if (data?.type === 'probe') {
    try {
      opfsRoot = await navigator.storage.getDirectory()
      const result = await probe(opfsRoot, data.name)
      self.postMessage({ type: 'ready', id: data.id, ...result })
    } catch (error) {
      self.postMessage({ type: 'ready', id: data.id, supported: false, error: `${error?.name || 'Error'}: ${error?.message || error}` })
    }
    return
  }

  if (data?.type !== 'write') return
  try {
    const bytes = await writeFile(data)
    self.postMessage({ type: 'written', id: data.id, bytes })
  } catch (error) {
    self.postMessage({
      type: 'written',
      id: data.id,
      error: `${error?.name || 'Error'}: ${error?.message || error}`,
    })
  }
}
