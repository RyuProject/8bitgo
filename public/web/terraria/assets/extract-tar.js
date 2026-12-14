/**
 * 把 TAR 条目流式写入 OPFS，并让相邻小文件的磁盘写入与解压读取重叠。
 *
 * 上游逐个条目都等到 OPFS 写完才通知 tar 解析器继续；Terraria 的素材归档有数千个
 * 小文件，这会把每次目录查找、建流和提交写入都串起来。这里限制并行条数与暂存字节，
 * 在不把整份归档塞进内存的前提下流水化小文件；大文件仍直接流式写，保证峰值内存有界。
 */
export async function extractTarOptimized(input, root, onEntry, { tar, fromWeb, toWeb }) {
  const source = fromWeb(input)
  const parser = tar.extract()
  const directoryHandles = new Map([["", root]])
  const pendingWrites = new Set()
  const writesByPath = new Map()
  const maxBufferedBytes = 32 * 1024 * 1024
  const maxBufferedEntryBytes = 8 * 1024 * 1024
  const maxPendingWrites = 8
  let bufferedBytes = 0
  let writeError = null

  async function getDirectory(parts) {
    let current = root
    let key = ""
    for (const part of parts) {
      key = key ? `${key}/${part}` : part
      let directory = directoryHandles.get(key)
      if (!directory) {
        directory = await current.getDirectoryHandle(part, { create: true })
        directoryHandles.set(key, directory)
      }
      current = directory
    }
    return current
  }

  async function drain(stream) {
    const reader = stream.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done || !value) return
    }
  }

  async function waitForCapacity(size) {
    while (pendingWrites.size >= maxPendingWrites || bufferedBytes + size > maxBufferedBytes) {
      if (writeError) throw writeError
      if (pendingWrites.size === 0) return
      await Promise.race(pendingWrites)
    }
    if (writeError) throw writeError
  }

  function scheduleWrite(path, fileHandle, blob, size) {
    bufferedBytes += size
    const previous = writesByPath.get(path)
    let job
    job = (async () => {
      try {
        if (previous) await previous
        if (writeError) throw writeError
        const writable = await fileHandle.createWritable()
        await blob.stream().pipeTo(writable)
      } catch (error) {
        writeError ||= error
      } finally {
        bufferedBytes -= size
        pendingWrites.delete(job)
        if (writesByPath.get(path) === job) writesByPath.delete(path)
      }
    })()
    pendingWrites.add(job)
    writesByPath.set(path, job)
  }

  parser.on("entry", (header, entryStream, next) => {
    void (async () => {
      if (writeError) throw writeError
      const stream = toWeb(entryStream)
      const parts = header.name.split("/")
      if (parts[parts.length - 1] === "") parts.pop()
      if (parts[0] === root.name) parts.shift()
      if (parts.length === 0) {
        await drain(stream)
        onEntry?.("directory", "")
        return
      }

      if (header.type === "directory") {
        await getDirectory(parts)
        await drain(stream)
        onEntry?.("directory", parts[parts.length - 1])
        return
      }

      if (header.type !== "file") {
        await drain(stream)
        return
      }

      const name = parts[parts.length - 1]
      const parent = await getDirectory(parts.slice(0, -1))
      const fileHandle = await parent.getFileHandle(name, { create: true })
      const path = parts.join("/")
      const size = Math.max(0, Number(header.size) || 0)

      if (size > maxBufferedEntryBytes) {
        await Promise.all(pendingWrites)
        if (writeError) throw writeError
        const previous = writesByPath.get(path)
        if (previous) await previous
        const writable = await fileHandle.createWritable()
        await stream.pipeTo(writable)
      } else {
        await waitForCapacity(size)
        const reader = stream.getReader()
        const chunks = []
        let actualSize = 0
        for (;;) {
          const { done, value } = await reader.read()
          if (done || !value) break
          chunks.push(value)
          actualSize += value.byteLength
        }
        scheduleWrite(path, fileHandle, new Blob(chunks), actualSize)
      }
      onEntry?.("file", name)
    })().then(() => next(), next)
  })

  const finished = new Promise((resolve, reject) => {
    parser.on("finish", resolve)
    parser.on("error", reject)
  })
  source.pipe(parser)

  try {
    await finished
    await Promise.all(pendingWrites)
    if (writeError) throw writeError
  } catch (error) {
    await Promise.allSettled(pendingWrites)
    throw writeError || error
  }
}
