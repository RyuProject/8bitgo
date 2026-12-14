/**
 * 游戏录制：最长 60 秒，录完直接下载到本地，不经过服务器。
 *
 * 画面来源有两种：
 *   - canvas：用 captureStream() 拿实时画面（jsnes / js-dos / EmulatorJS / Ruffle 都是画在 canvas 上）
 *   - stream：已经有现成的 MediaStream（云联机的 WebRTC 流，音视频都在里面）
 *
 * 声音是各引擎最不统一的地方：能给到 AudioNode 或 MediaStreamTrack 就混进去，
 * 给不了就只录画面 —— 宁可没声音，也不要因为拿不到音频就整个录不了。
 */

/** 硬上限。超过就自动停，避免录出几百 MB 的文件把内存吃光 */
export const MAX_RECORD_MS = 60_000
/** 单次录像占用上限；MediaRecorder 的码率参数只是提示，不能拿来保证内存用量。 */
const MAX_RECORD_BYTES = 96 * 1024 * 1024

export interface RecordSources {
  /** 画面：canvas（会调 captureStream） */
  canvas?: HTMLCanvasElement | null
  /** 画面 + 声音：现成的 MediaStream（云联机） */
  stream?: MediaStream | null
  /** 声音：WebAudio 节点（会接一个 MediaStreamDestination 出来） */
  audioNode?: AudioNode | null
  /** 声音所在的 AudioContext（配合 audioNode 用） */
  audioContext?: AudioContext | null
}

export interface Recording {
  blob: Blob
  /** 实际时长（毫秒） */
  durationMs: number
  hasAudio: boolean
}

export interface Recorder {
  readonly recording: boolean
  /** 已录制毫秒数 */
  elapsed: () => number
  stop: () => Promise<Recording | null>
  /** 提前放弃，不产出文件 */
  cancel: () => void
}

/**
 * 按优先级列出浏览器能录的格式。
 * MP4 放前面是为了让录制结果能直接用于常见剪辑与分享工具；仍保留 WebM，
 * 因为部分浏览器只实现了 VP8 / VP9，不能为了文件后缀让这些设备彻底失去录制能力。
 */
function supportedMimeTypes(): string[] {
  const candidates = [
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    'video/webm;codecs=vp8,opus',
    'video/webm;codecs=vp9,opus',
    'video/mp4;codecs=avc1.42E01E',
    'video/mp4',
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8',
    'video/webm',
  ]
  if (typeof MediaRecorder === 'undefined') return []
  if (typeof MediaRecorder.isTypeSupported !== 'function') return []
  return candidates.filter((type) => {
    try { return MediaRecorder.isTypeSupported(type) } catch { return false }
  })
}

export function canRecord(sources: RecordSources): boolean {
  if (typeof MediaRecorder === 'undefined' || typeof MediaStream === 'undefined') return false
  if (sources.stream) {
    try {
      // 直播观看页的 MediaStream 可能只剩音轨，或房主断线后视频轨已结束。
      // 这种状态不能显示成可录制游戏画面。
      return sources.stream.getVideoTracks().some((track) => track.readyState !== 'ended')
    } catch {
      return false
    }
  }
  return Boolean(sources.canvas && typeof sources.canvas.captureStream === 'function')
}

/**
 * 开始录制。支持时返回 MP4，否则退回 WebM；到 60 秒会自动停，
 * 这时 stop() 拿到的仍然是完整的那 60 秒。
 */
export function startRecording(sources: RecordSources, opts: { fps?: number; maxMs?: number; onAutoStop?: () => void } = {}): Recorder | null {
  if (!canRecord(sources) || typeof MediaStream === 'undefined') return null

  const requestedMax = Number.isFinite(opts.maxMs) ? Number(opts.maxMs) : MAX_RECORD_MS
  const maxMs = Math.max(1_000, Math.min(requestedMax, MAX_RECORD_MS))
  let tracks: MediaStreamTrack[] = []
  const ownedTracks: MediaStreamTrack[] = []
  /** 录完要断开的临时节点 */
  let audioDest: MediaStreamAudioDestinationNode | null = null

  const releaseInputs = () => {
    if (audioDest && sources.audioNode) {
      try { sources.audioNode.disconnect(audioDest) } catch { /* 已经断开时仍继续释放音轨 */ }
    }
    try { audioDest?.disconnect() } catch { /* 某些 AudioNode 实现没有可断开的输出 */ }
    audioDest = null
    for (const track of ownedTracks.splice(0)) {
      try { track.stop() } catch { /* 单条轨道异常不能阻断其它轨道释放 */ }
    }
  }

  let stream: MediaStream
  let recorder: MediaRecorder | null = null
  let hasAudio = false
  try {
    if (sources.stream) {
      tracks = sources.stream.getTracks().filter((track) => track.readyState !== 'ended')
    } else if (sources.canvas) {
      const videoStream = sources.canvas.captureStream(opts.fps ?? 30)
      ownedTracks.push(...videoStream.getTracks())
      tracks = videoStream.getTracks().filter((track) => track.readyState !== 'ended')
    }
    if (!tracks.some((track) => track.kind === 'video')) {
      releaseInputs()
      return null
    }

    // 单独给的音频源（canvas 那条路才需要）；音频桥失效时保留无声画面录制。
    if (!sources.stream && sources.audioNode && sources.audioContext) {
      let candidate: MediaStreamAudioDestinationNode | null = null
      try {
        candidate = sources.audioContext.createMediaStreamDestination()
        sources.audioNode.connect(candidate)
        audioDest = candidate
        const audioTracks = candidate.stream.getAudioTracks()
        ownedTracks.push(...audioTracks)
        tracks.push(...audioTracks)
      } catch {
        for (const track of candidate?.stream.getTracks() ?? []) {
          try { track.stop() } catch { /* 音频桥失败不能阻断画面录像 */ }
        }
        if (candidate && sources.audioNode) {
          try { sources.audioNode.disconnect(candidate) } catch { /* connect 失败时也要移除可能已建立的支路 */ }
        }
        try { candidate?.disconnect() } catch { /* 释放部分初始化的音频目的地 */ }
        audioDest = null
      }
    }

    stream = new MediaStream(tracks)
    hasAudio = tracks.some((track) => track.kind === 'audio')
  } catch {
    releaseInputs()
    return null
  }

  let outputMimeType = 'video/webm'

  const chunks: BlobPart[] = []
  let recordedBytes = 0
  let discardResult = false
  let failure: Error | null = null
  const startedAt = performance.now()
  let stoppedAt = 0
  let autoStopTimer = 0
  let stopCompletionTimer = 0
  let stopping = false
  let settled = false
  let autoStopNotified = false
  let resolveDone!: () => void
  let rejectDone!: (error: Error) => void
  const done = new Promise<void>((resolve, reject) => {
    resolveDone = resolve
    rejectDone = reject
  })

  const cleanup = () => {
    window.clearTimeout(autoStopTimer)
    window.clearTimeout(stopCompletionTimer)
    for (const track of tracks) track.removeEventListener('ended', onVideoTrackEnded)
    if (recorder) {
      recorder.ondataavailable = null
      recorder.onerror = null
      recorder.onstop = null
    }
    releaseInputs()
  }

  const settle = (error?: Error | null) => {
    if (settled) return
    settled = true
    stoppedAt = performance.now()
    cleanup()
    const finalError = failure ?? error
    if (finalError) rejectDone(finalError)
    else resolveDone()
  }

  const notifyAutoStop = () => {
    if (autoStopNotified) return
    autoStopNotified = true
    try { opts.onAutoStop?.() } catch { /* UI 通知异常不能影响录制资源清理 */ }
  }

  const finish = (error?: Error) => {
    if (error && !failure) failure = error
    if (stopping || settled) return done
    stopping = true
    window.clearTimeout(autoStopTimer)
    stopCompletionTimer = window.setTimeout(() => {
      settle(failure ?? new Error('浏览器未能结束游戏录制，请重试'))
    }, 5_000)
    try {
      if (recorder!.state !== 'inactive') recorder!.stop()
      else settle(failure)
    } catch (stopError) {
      settle(failure ?? (stopError instanceof Error ? stopError : new Error(String(stopError))))
    }
    return done
  }

  const onVideoTrackEnded = () => {
    if (stopping || settled) return
    void finish().then(notifyAutoStop, notifyAutoStop)
  }

  // 用完整 MP4 编码声明，避免浏览器在通用 video/mp4 下选出兼容性差的音轨；
  // 不传 timeslice，让浏览器停止时一次性写出完整容器，避免短间隔分段拼出不连续时间戳。
  // 录制最长 60 秒，限制录制器内部缓存；最终片段仍按 96 MiB 上限拒绝。
  let started = false
  for (const mimeType of [...supportedMimeTypes(), undefined]) {
    let candidate: MediaRecorder
    try {
      candidate = new MediaRecorder(
        stream,
        mimeType ? { mimeType, videoBitsPerSecond: 2_500_000 } : { videoBitsPerSecond: 2_500_000 },
      )
    } catch {
      continue
    }

    recorder = candidate
    outputMimeType = candidate.mimeType || mimeType || 'video/webm'
    candidate.ondataavailable = (event) => {
      if (recorder !== candidate) return
      const size = Number(event.data?.size) || 0
      if (!size || discardResult || settled) return
      // 未指定 MIME 时，浏览器可能等到产出媒体片段才确定实际封装。
      if (typeof event.data.type === 'string' && event.data.type.startsWith('video/')) {
        outputMimeType = event.data.type
      }
      if (recordedBytes + size > MAX_RECORD_BYTES) {
        discardResult = true
        chunks.length = 0
        void finish(new Error('录像超过 96 MiB，已自动停止；请缩短录像时长后重试')).then(notifyAutoStop, notifyAutoStop)
        return
      }
      recordedBytes += size
      chunks.push(event.data)
    }
    candidate.onerror = (event) => {
      if (recorder !== candidate) return
      const recorderError = (event as Event & { error?: DOMException }).error
      const error = recorderError instanceof Error ? recorderError : new Error('游戏录制失败')
      void finish(error).then(notifyAutoStop, notifyAutoStop)
    }
    candidate.onstop = () => {
      if (recorder !== candidate) return
      const endedUnexpectedly = !stopping
      settle(failure)
      // 直播源断开或浏览器意外结束录制时，要把已经录下的部分交给 UI 收尾。
      if (endedUnexpectedly) notifyAutoStop()
    }
    try {
      candidate.start()
      if (candidate.state !== 'recording') throw new Error('录制器没有进入 recording 状态')
      started = true
      break
    } catch {
      candidate.ondataavailable = null
      candidate.onerror = null
      candidate.onstop = null
      recorder = null
      chunks.length = 0
      recordedBytes = 0
      if (candidate.state !== 'inactive') {
        try { candidate.stop() } catch { /* start 失败后的清理由释放输入轨兜底 */ }
        break
      }
    }
  }
  if (!started || !recorder) {
    discardResult = true
    releaseInputs()
    return null
  }
  for (const track of tracks) {
    if (track.kind === 'video') track.addEventListener('ended', onVideoTrackEnded, { once: true })
  }
  autoStopTimer = window.setTimeout(() => {
    void finish().then(notifyAutoStop, notifyAutoStop)
  }, maxMs)

  return {
    get recording() {
      return recorder.state === 'recording'
    },
    elapsed: () => Math.min((stoppedAt || performance.now()) - startedAt, maxMs),
    stop: async () => {
      const durationMs = Math.min((stoppedAt || performance.now()) - startedAt, maxMs)
      await finish()
      if (discardResult || chunks.length === 0) return null
      return { blob: new Blob(chunks, { type: outputMimeType }), durationMs, hasAudio }
    },
    cancel: () => {
      discardResult = true
      chunks.length = 0
      void finish().catch(() => {})
    },
  }
}

/* ---------------- 下载 ---------------- */

/** 存到本地。全程在浏览器里，不上传任何东西 */
export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  // 立刻 revoke 会让 Safari 来不及取文件，等一下再放
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

/** 用游戏名 + 时间戳拼一个不会互相覆盖的文件名 */
export function mediaFileName(gameName: string, ext: string): string {
  const safe = (gameName || 'game').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 40)
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  return `${safe}-${stamp}.${ext}`
}

/** canvas 转 blob（截屏用）。WebGL 画布必须在同一帧里取，调用方注意时机 */
export function canvasToBlob(canvas: HTMLCanvasElement, type = 'image/png'): Promise<Blob | null> {
  return new Promise((resolve) => {
    try {
      canvas.toBlob((b) => resolve(b), type)
    } catch {
      resolve(null)
    }
  })
}

/**
 * 等 captureStream 的第一帧真正落到 video。
 *
 * 不能只等 play()：它只表示播放请求被接受，此时 videoWidth 仍可能是 0，立刻 drawImage
 * 会得到空图。requestVideoFrameCallback 是最准的判据；老浏览器退回 loadeddata，最后再用
 * 超时兜底，保证截图按钮不会把界面永久挂住。
 */
function waitForCapturedFrame(video: HTMLVideoElement): Promise<void> {
  return new Promise((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      window.clearTimeout(timer)
      resolve()
    }
    const timer = window.setTimeout(finish, 1500)
    const rvfc = (video as HTMLVideoElement & { requestVideoFrameCallback?: (cb: () => void) => number })
      .requestVideoFrameCallback
    if (typeof rvfc === 'function') rvfc.call(video, finish)
    else video.addEventListener('loadeddata', () => window.setTimeout(finish, 120), { once: true })
  })
}

/**
 * 从 Canvas 截一张真实画面，兼容 Unity / Ruffle 这类 preserveDrawingBuffer=false 的 WebGL。
 *
 * WebGL 为了性能通常会在合成后清掉后备缓冲区；这时直接 canvas.toBlob() 得到的是黑图或
 * 全透明图。captureStream 取的是浏览器合成器看到的帧，不要求游戏为了截图常驻保留缓冲，
 * 因而不会给每一帧都增加显存复制成本。流式路径不可用时可以选择退回直接读取，普通 2D
 * Canvas 在 Safari 等实现不完整的浏览器里仍能截图。
 */
export async function captureCanvasScreenshot(
  canvas: HTMLCanvasElement,
  options: { directFallback?: boolean } = {},
): Promise<Blob | null> {
  let stream: MediaStream | null = null
  const video = document.createElement('video')
  try {
    if (typeof canvas.captureStream !== 'function') throw new Error('captureStream unavailable')
    stream = canvas.captureStream()
    video.muted = true
    video.playsInline = true
    video.srcObject = stream
    video.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0;pointer-events:none'
    document.body.appendChild(video)
    await video.play().catch(() => {})
    await waitForCapturedFrame(video)
    if (!video.videoWidth || !video.videoHeight) throw new Error('captured frame unavailable')

    const out = document.createElement('canvas')
    out.width = video.videoWidth
    out.height = video.videoHeight
    const ctx = out.getContext('2d')
    if (!ctx) throw new Error('2d canvas unavailable')
    ctx.drawImage(video, 0, 0)
    const blob = await canvasToBlob(out)
    if (blob) return blob
  } catch {
    /* 下面按调用方选择退回普通 Canvas 截图 */
  } finally {
    stream?.getTracks().forEach((track) => track.stop())
    video.srcObject = null
    video.remove()
  }
  return options.directFallback === false ? null : canvasToBlob(canvas)
}

/**
 * 帧缓冲像素不是方的时（DOS 的 320×200 / 640×400 按 4:3 显示），截图按显示比例输出。
 * 只放大、不缩小，任何一行一列像素都不丢；比例差 1% 以内视为一致，原样返回。
 */
export function aspectCorrectedSize(
  width: number,
  height: number,
  displayAspect?: number,
): { width: number; height: number } {
  if (
    !displayAspect || !Number.isFinite(displayAspect) || displayAspect <= 0
    || !(width > 0) || !(height > 0)
  ) return { width, height }
  const current = width / height
  if (Math.abs(current / displayAspect - 1) < 0.01) return { width, height }
  return current > displayAspect
    ? { width, height: Math.round(width / displayAspect) }
    : { width: Math.round(height * displayAspect), height }
}

/**
 * ImageData 转 blob（js-dos 的 ci.screenshot() 给的是 ImageData）。
 * `displayAspect` 给了就按显示比例输出（最近邻放大，像素画不糊），和玩家在画面上看到的一致。
 */
export function imageDataToBlob(data: ImageData, type = 'image/png', displayAspect?: number): Promise<Blob | null> {
  const canvas = document.createElement('canvas')
  canvas.width = data.width
  canvas.height = data.height
  const ctx = canvas.getContext('2d')
  if (!ctx) return Promise.resolve(null)
  ctx.putImageData(data, 0, 0)
  const size = aspectCorrectedSize(data.width, data.height, displayAspect)
  if (size.width === data.width && size.height === data.height) return canvasToBlob(canvas, type)
  const out = document.createElement('canvas')
  out.width = size.width
  out.height = size.height
  const outCtx = out.getContext('2d')
  if (!outCtx) return canvasToBlob(canvas, type)
  outCtx.imageSmoothingEnabled = false
  outCtx.drawImage(canvas, 0, 0, size.width, size.height)
  return canvasToBlob(out, type)
}
