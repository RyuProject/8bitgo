export interface OptimizedCardVideo {
  blob: Blob
  extension: '.mp4' | '.webm'
  transcoded: boolean
  keptOriginalBecause?: 'already-suitable' | 'transcode-larger' | 'transcode-invalid'
  cacheable: boolean
  originalSize: number
  outputSize: number
  width: number
  height: number
  duration: number
}

type RecorderFormat = { mimeType: string; extension: '.mp4' | '.webm' }

const MAX_EDGE = 640
const OUTPUT_FPS = 24
const MIN_BITRATE = 300_000
const MAX_BITRATE = 750_000
const VIDEO_EDGE_CACHE_MAX_BYTES = 32 * 1024 * 1024
const VIDEO_EDGE_CACHE_TARGET_BYTES = 30 * 1024 * 1024

type FrameCallbackVideo = HTMLVideoElement & {
  requestVideoFrameCallback?: (callback: (now: number, metadata: { mediaTime: number }) => void) => number
  cancelVideoFrameCallback?: (handle: number) => void
}

function sourceExtension(file: File): '.mp4' | '.webm' {
  const fromMime = file.type.toLowerCase().split(';', 1)[0]
  if (fromMime === 'video/mp4') return '.mp4'
  if (fromMime === 'video/webm') return '.webm'
  return '.mp4'
}

function recorderFormats(): RecorderFormat[] {
  if (typeof MediaRecorder === 'undefined') {
    throw new Error('当前浏览器不支持视频转码，请使用最新版 Chrome、Edge 或 Safari 上传')
  }

  // H.264 优先，能覆盖更多手机硬件解码器；仅在不支持 MP4 编码时退到更省流量的 VP9 WebM。
  const candidates: RecorderFormat[] = [
    { mimeType: 'video/mp4;codecs=avc1.42E01E', extension: '.mp4' },
    { mimeType: 'video/mp4', extension: '.mp4' },
    { mimeType: 'video/webm;codecs=vp9', extension: '.webm' },
    { mimeType: 'video/webm;codecs=vp8', extension: '.webm' },
    { mimeType: 'video/webm', extension: '.webm' },
  ]
  if (typeof MediaRecorder.isTypeSupported !== 'function') return candidates
  return candidates.filter(({ mimeType }) => {
    try { return MediaRecorder.isTypeSupported(mimeType) } catch { return false }
  })
}

/** 浏览器的支持探测偶尔和实际构造结果不一致，逐个尝试才能避免一次误报就阻断上传。 */
function createRecorder(stream: MediaStream, videoBitsPerSecond: number): { recorder: MediaRecorder; extension: '.mp4' | '.webm'; mimeType: string } {
  const formats = recorderFormats()
  for (const format of formats) {
    try {
      return {
        recorder: new MediaRecorder(stream, { mimeType: format.mimeType, videoBitsPerSecond }),
        extension: format.extension,
        mimeType: format.mimeType,
      }
    } catch { /* 支持探测和构造结果不一致时继续尝试下一种容器 / 编码 */ }
  }
  // 少数浏览器的支持探测与实际可用编码器不一致；无 MIME 提示再让浏览器选默认编码。
  for (const options of [{ videoBitsPerSecond }, {}]) {
    try {
      const recorder = new MediaRecorder(stream, options)
      const mimeType = recorder.mimeType.toLowerCase()
      const extension = mimeType.includes('webm') ? '.webm' : mimeType.includes('mp4') ? '.mp4' : null
      if (extension) return { recorder, extension, mimeType: recorder.mimeType }
    } catch { /* 默认编码器也不可用时给出明确错误 */ }
  }
  throw new Error('当前浏览器无法启动可用的视频编码器，请更新浏览器后再上传')
}

function loadVideo(video: HTMLVideoElement, url: string, timeoutMs = 20_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timeout = window.setTimeout(() => finish(new Error('读取视频信息超时，请检查文件是否损坏')), timeoutMs)
    const finish = (error?: Error) => {
      window.clearTimeout(timeout)
      video.removeEventListener('loadedmetadata', onLoaded)
      video.removeEventListener('error', onError)
      if (error) reject(error)
      else resolve()
    }
    const onLoaded = () => finish()
    const onError = () => finish(new Error('浏览器无法解码这个视频文件，请换成 MP4 或 WebM 后再试'))
    video.addEventListener('loadedmetadata', onLoaded, { once: true })
    video.addEventListener('error', onError, { once: true })
    video.src = url
    video.load()
  })
}

/** 有些浏览器只有画布已产出首帧后才派发 MediaRecorder 的 start；先拿到解码帧避免短片空录。 */
function waitForVideoFrame(video: HTMLVideoElement): Promise<void> {
  if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const timeout = window.setTimeout(() => finish(new Error('读取视频首帧超时，请检查文件是否损坏')), 20_000)
    const finish = (error?: Error) => {
      window.clearTimeout(timeout)
      video.removeEventListener('loadeddata', onLoaded)
      video.removeEventListener('error', onError)
      if (error) reject(error)
      else resolve()
    }
    const onLoaded = () => finish()
    const onError = () => finish(new Error('视频首帧解码失败，请换成 MP4 或 WebM 后重试'))
    video.addEventListener('loadeddata', onLoaded, { once: true })
    video.addEventListener('error', onError, { once: true })
  })
}

/** 元数据完整不代表文件尾部可解码；定位到末段，避免把被截断的容器当作成功转码。 */
function waitForSeekedFrame(video: HTMLVideoElement, time: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timeout = window.setTimeout(() => finish(new Error('读取转码视频末帧超时')), 10_000)
    const finish = (error?: Error) => {
      window.clearTimeout(timeout)
      video.removeEventListener('seeked', onSeeked)
      video.removeEventListener('error', onError)
      if (error) reject(error)
      else resolve()
    }
    const onSeeked = () => {
      if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
        finish(new Error('转码视频末帧无法解码'))
        return
      }
      finish()
    }
    const onError = () => finish(new Error('转码视频末帧无法解码'))
    video.addEventListener('seeked', onSeeked, { once: true })
    video.addEventListener('error', onError, { once: true })
    try { video.currentTime = time } catch { finish(new Error('转码视频末帧无法定位')) }
  })
}

/** 某些嵌入式浏览器会返回非空但时间轴损坏的录制结果，上传前必须核对容器元数据。 */
async function inspectRecordedVideo(blob: Blob): Promise<{ width: number; height: number; duration: number }> {
  const url = URL.createObjectURL(blob)
  let probe: HTMLVideoElement | null = null
  try {
    probe = document.createElement('video')
    probe.preload = 'auto'
    await loadVideo(probe, url, 10_000)
    if (Number.isFinite(probe.duration) && probe.duration > 0) {
      const tailWindow = Math.min(0.1, probe.duration * 0.1)
      await waitForSeekedFrame(probe, Math.max(0, probe.duration - tailWindow))
    }
    return { width: probe.videoWidth, height: probe.videoHeight, duration: probe.duration }
  } finally {
    try {
      probe?.removeAttribute('src')
      probe?.load()
    } catch { /* 媒体元素已被浏览器销毁时仍要释放对象 URL */ }
    URL.revokeObjectURL(url)
  }
}

/**
 * 上传前在管理员浏览器里压成适合卡片显示的无声短片。
 * 长边不超过 640px / 24fps 足够覆盖约 288px 的卡片封面及高密度屏，同时把弱网下载量压下来；
 * 保留源画幅比例，裁切仍交给 GameCover 的 object-cover，避免把横版游戏画面硬裁掉。
 */
export async function optimizeCardVideo(file: File, onProgress?: (percent: number) => void): Promise<OptimizedCardVideo> {
  const objectUrl = URL.createObjectURL(file)
  const video = document.createElement('video')
  video.muted = true
  video.playsInline = true
  video.preload = 'metadata'
  let stream: MediaStream | null = null
  let recorder: MediaRecorder | null = null
  let animationFrame = 0
  let videoFrameCallback = 0
  let stopped = false

  try {
    await loadVideo(video, objectUrl)
    const sourceWidth = video.videoWidth
    const sourceHeight = video.videoHeight
    const duration = video.duration
    if (!Number.isFinite(duration) || duration <= 0 || sourceWidth < 2 || sourceHeight < 2) {
      throw new Error('视频时长或画面尺寸无效')
    }

    const scale = Math.min(1, MAX_EDGE / sourceWidth, MAX_EDGE / sourceHeight)
    const even = (value: number) => Math.max(2, Math.floor(value / 2) * 2)
    const width = even(sourceWidth * scale)
    const height = even(sourceHeight * scale)
    const sourceMime = file.type.toLowerCase().split(';', 1)[0].trim()
    const sourceNameExt = file.name.match(/\.[a-z0-9]+$/i)?.[0].toLowerCase()
    const sourceIsBrowserFriendly = (sourceMime === 'video/mp4' && (!sourceNameExt || sourceNameExt === '.mp4' || sourceNameExt === '.m4v'))
      || (sourceMime === 'video/webm' && (!sourceNameExt || sourceNameExt === '.webm'))
    const pixelBitrate = Math.min(MAX_BITRATE, Math.round(width * height * 2.2))
    // Worker 整段缓存上限是 32 MiB；按片长预留余量，长预览会适当降低码率以增加弱网命中缓存的机会。
    const cacheBitrate = Math.floor((VIDEO_EDGE_CACHE_TARGET_BYTES * 8) / duration)
    // 小画布的像素预算可能低于通用下限；不能为了“保底”反而给低分辨率视频过量码率。
    const minimumBitrate = Math.min(MIN_BITRATE, pixelBitrate)
    const targetBitrate = Math.max(minimumBitrate, Math.min(pixelBitrate, cacheBitrate))
    const sourceBitrate = file.size * 8 / duration
    // 已经适合卡片的常见 MP4 / WebM 不再做一次实时编码，避免管理员等待并避免有损重压。
    // 文件平均码率包含可能存在的音轨，按整体体积保守判断；卡片仍会静音播放。
    if (sourceIsBrowserFriendly && scale === 1 && sourceBitrate <= targetBitrate) {
      onProgress?.(100)
      return {
        blob: file,
        extension: sourceExtension(file),
        transcoded: false,
        keptOriginalBecause: 'already-suitable',
        cacheable: file.size <= VIDEO_EDGE_CACHE_MAX_BYTES,
        originalSize: file.size,
        outputSize: file.size,
        width: sourceWidth,
        height: sourceHeight,
        duration,
      }
    }

    if (typeof HTMLCanvasElement === 'undefined' || typeof HTMLCanvasElement.prototype.captureStream !== 'function') {
      throw new Error('当前浏览器不支持本地视频转码，请使用最新版 Chrome、Edge 或 Safari 上传')
    }

    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext('2d', { alpha: false, desynchronized: true })
    if (!context) throw new Error('无法创建视频转码画布')

    stream = canvas.captureStream(OUTPUT_FPS)
    await waitForVideoFrame(video)
    try {
      // 首帧先写进 Canvas 再启动 MediaRecorder，防止短片结束早于浏览器开始派发录制事件。
      context.drawImage(video, 0, 0, width, height)
    } catch {
      throw new Error('读取视频画面失败，请换成 MP4 或 WebM 后重试')
    }
    // 卡片预览静音播放，不复制原音轨；按输出像素数设码率，避免小分辨率也背上高码率。
    const { recorder: activeRecorder, extension: recorderExtension, mimeType: recorderMimeType } = createRecorder(stream, targetBitrate)
    recorder = activeRecorder
    const chunks: BlobPart[] = []

    const output = await new Promise<Blob>((resolve, reject) => {
      let settled = false
      let lastProgress = 0
      let lastMediaTime: number | null = null
      let frameAccumulator = 0
      const timeoutMs = Math.min(30 * 60_000, Math.max(60_000, duration * 4_000 + 30_000))
      const timeout = window.setTimeout(() => finish(new Error('视频转码超时，请缩短视频或换一台设备上传')), timeoutMs)
      const source = video as FrameCallbackVideo
      const scheduleDraw = () => {
        if (typeof source.requestVideoFrameCallback === 'function') {
          try {
            videoFrameCallback = source.requestVideoFrameCallback(draw)
            return
          } catch { /* 个别浏览器暴露了接口却无法调度时退回 rAF，不能让整段转码挂住 */ }
        }
        animationFrame = window.requestAnimationFrame(draw)
      }
      const cancelScheduledDraw = () => {
        if (videoFrameCallback && typeof source.cancelVideoFrameCallback === 'function') {
          try { source.cancelVideoFrameCallback(videoFrameCallback) } catch { /* 收尾不能被浏览器取消接口的异常阻断 */ }
          videoFrameCallback = 0
        }
        if (animationFrame) {
          window.cancelAnimationFrame(animationFrame)
          animationFrame = 0
        }
      }
      const finish = (error?: Error) => {
        if (settled) return
        settled = true
        window.clearTimeout(timeout)
        cancelScheduledDraw()
        video.removeEventListener('error', onVideoError)
        video.removeEventListener('ended', stop)
        if (error) reject(error)
        else {
          try {
            const blob = new Blob(chunks, { type: recorder?.mimeType || recorderMimeType })
            if (!blob.size) reject(new Error('视频转码没有生成可用文件'))
            else resolve(blob)
          } catch {
            reject(new Error('无法整理转码结果，请释放设备空间后重试'))
          }
        }
      }
      const stop = () => {
        if (!recorder || recorder.state === 'inactive') return
        try { recorder.stop() } catch { finish(new Error('视频编码器无法正常结束，请重试')) }
      }
      const onVideoError = () => finish(new Error('视频解码在转码过程中失败，请换成 MP4 或 WebM 后重试'))
      const draw = (_now?: number, metadata?: { mediaTime: number }) => {
        animationFrame = 0
        videoFrameCallback = 0
        if (stopped || settled) return
        const mediaTime = metadata?.mediaTime ?? video.currentTime
        if (lastMediaTime === null) lastMediaTime = mediaTime
        else {
          // 直接比较“两帧是否相隔 1/24 秒”会把 30fps 源降到约 15fps；累计时间才能稳定抽到目标 24fps。
          frameAccumulator += Math.max(0, mediaTime - lastMediaTime) * OUTPUT_FPS
          lastMediaTime = mediaTime
        }
        if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
          (video.ended || frameAccumulator >= 1 - 1e-6)) {
          try {
            context.drawImage(video, 0, 0, width, height)
            frameAccumulator = frameAccumulator >= 1
              ? frameAccumulator - Math.max(1, Math.floor(frameAccumulator))
              : 0
            const percent = Math.min(99, Math.floor((video.currentTime / duration) * 100))
            if (percent !== lastProgress) {
              lastProgress = percent
              onProgress?.(percent)
            }
          } catch {
            finish(new Error('读取视频画面失败，请换成 MP4 或 WebM 后重试'))
            return
          }
        }
        if (video.ended) stop()
        else scheduleDraw()
      }

      recorder!.ondataavailable = (event) => {
        if (event.data.size) chunks.push(event.data)
      }
      recorder!.onerror = () => finish(new Error('视频编码失败，请换成 MP4 或 WebM 后重试'))
      recorder!.onstop = () => {
        // 意外停止不能把一段只录到一半的文件当成成功结果交给 R2。
        if (video.ended) finish()
        else finish(new Error('视频编码提前停止，请重试或换一台设备上传'))
      }
      video.addEventListener('error', onVideoError, { once: true })
      video.addEventListener('ended', stop, { once: true })

      try {
        // 小于 2 秒的素材必须更早刷出分段；否则结束事件可能先于首个 dataavailable，MP4 会只留下空 Blob。
        recorder!.start(duration < 2 ? 100 : 1000)
        // start() 会同步进入 recording；首帧已在录制前写入画布，短片不会在首帧捕获前结束。
        void video.play().then(() => draw(), () => finish(new Error('无法播放所选视频，转码已取消')))
      } catch {
        finish(new Error('无法启动视频编码器，请更新浏览器后重试'))
      }
    })

    const mimeType = recorder?.mimeType || recorderMimeType
    const ext = mimeType.toLowerCase().includes('webm') ? '.webm' : recorderExtension
    let outputIsValid = false
    try {
      const encoded = await inspectRecordedVideo(output)
      const durationTolerance = Math.max(0.05, Math.min(0.25, duration * 0.04))
      outputIsValid = Number.isFinite(encoded.duration)
        && Math.abs(encoded.duration - duration) <= durationTolerance
        && encoded.width === width
        && encoded.height === height
    } catch { /* 非空 Blob 也可能不能解码；用原片回退或拒绝损坏输出 */ }
    if (!outputIsValid && !sourceIsBrowserFriendly) {
      throw new Error('浏览器生成的视频时间轴不完整，请使用最新版 Chrome、Edge 或 Safari 重试')
    }
    const useOriginal = sourceIsBrowserFriendly && (!outputIsValid || output.size >= file.size)
    const blob = useOriginal ? file : output
    const extension = useOriginal ? sourceExtension(file) : ext
    onProgress?.(100)
    return {
      blob,
      extension,
      transcoded: !useOriginal,
      keptOriginalBecause: useOriginal ? outputIsValid ? 'transcode-larger' : 'transcode-invalid' : undefined,
      cacheable: blob.size <= VIDEO_EDGE_CACHE_MAX_BYTES,
      originalSize: file.size,
      outputSize: blob.size,
      width: useOriginal ? sourceWidth : width,
      height: useOriginal ? sourceHeight : height,
      duration,
    }
  } finally {
    stopped = true
    if (videoFrameCallback) {
      const source = video as FrameCallbackVideo
      if (typeof source.cancelVideoFrameCallback === 'function') {
        try { source.cancelVideoFrameCallback(videoFrameCallback) } catch { /* 资源清理继续完成 */ }
      }
    }
    if (animationFrame) window.cancelAnimationFrame(animationFrame)
    if (recorder && recorder.state !== 'inactive') {
      try { recorder.stop() } catch { /* 失败收尾时编码器可能已自行停止 */ }
    }
    for (const track of stream?.getTracks() ?? []) {
      try { track.stop() } catch { /* 单条媒体轨异常不能阻断其余资源释放 */ }
    }
    try { video.pause() } catch { /* 页面卸载期间媒体元素可能已失效 */ }
    try {
      video.removeAttribute('src')
      video.load()
    } catch { /* 清理失败不能让对象 URL 留在内存 */ }
    URL.revokeObjectURL(objectUrl)
  }
}
