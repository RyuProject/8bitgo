import test from 'node:test'
import assert from 'node:assert/strict'
import { optimizeCardVideo } from '../src/lib/videoTranscode.ts'

async function withFakeBrowser(options, run) {
  const names = ['document', 'window', 'HTMLCanvasElement', 'HTMLMediaElement', 'MediaRecorder']
  const original = new Map(names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]))
  const state = { ...options, recorderCount: 0, drawCount: 0, trackStopped: false, video: null, bitrate: 0, rafCount: 0, videoFrameCallbackCount: 0 }

  class FakeVideo extends EventTarget {
    constructor() {
      super()
      state.videoCount = (state.videoCount ?? 0) + 1
      const isProbe = state.videoCount > 1
      const sourceWidth = state.width ?? 1280
      const sourceHeight = state.height ?? 720
      const scale = Math.min(1, 640 / sourceWidth, 640 / sourceHeight)
      this.videoWidth = isProbe ? state.outputWidth ?? Math.floor(sourceWidth * scale / 2) * 2 : sourceWidth
      this.videoHeight = isProbe ? state.outputHeight ?? Math.floor(sourceHeight * scale / 2) * 2 : sourceHeight
      this.duration = isProbe ? state.outputDuration ?? state.duration ?? 4 : state.duration ?? 4
      let currentTime = 0
      Object.defineProperty(this, 'currentTime', {
        get: () => currentTime,
        set: (value) => {
          currentTime = value
          if (isProbe) queueMicrotask(() => {
            this.readyState = state.outputTailUndecodable ? 1 : 2
            this.dispatchEvent(new Event('seeked'))
          })
        },
      })
      this.currentTime = 0
      this.readyState = 2
      this.ended = false
      this.src = ''
      if (!isProbe) state.video = this
      if (state.useVideoFrameCallback) {
        let frameIndex = 0
        this.requestVideoFrameCallback = (callback) => {
          if (state.throwVideoFrameSchedule) throw new Error('synthetic scheduler failure')
          return setTimeout(() => {
            state.videoFrameCallbackCount++
            const mediaTime = state.frameTimes?.[frameIndex++] ?? (state.videoFrameCallbackCount > 1 ? this.duration : 0.5)
            this.currentTime = mediaTime
            if (mediaTime >= this.duration) {
              this.ended = true
              state.endedDispatched = true
            }
            callback(performance.now(), { mediaTime: this.currentTime })
            if (this.ended) this.dispatchEvent(new Event('ended'))
          }, 0)
        }
        this.cancelVideoFrameCallback = clearTimeout
      }
    }
    load() {
      if (this.src) queueMicrotask(() => this.dispatchEvent(new Event('loadedmetadata')))
    }
    play() { return Promise.resolve() }
    pause() {}
    removeAttribute(name) { if (name === 'src') this.src = '' }
  }

  class FakeCanvas {
    getContext() {
      return { drawImage() {
        state.drawCount++
        state.drawTimes ??= []
        state.drawTimes.push(state.video.currentTime)
        if (state.drawFails) throw new Error('synthetic draw failure')
      } }
    }
    captureStream(fps) {
      state.captureFps = fps
      return { getTracks: () => [{ stop() { state.trackStopped = true } }] }
    }
  }

  class FakeRecorder {
    static isTypeSupported() { return true }
    constructor(_stream, recorderOptions = {}) {
      state.recorderCount++
      if (state.rejectMime === recorderOptions.mimeType) throw new Error('synthetic unsupported codec')
      this.mimeType = recorderOptions.mimeType || state.defaultMime || 'video/webm'
      this.state = 'inactive'
      this.outputSize = state.outputSize ?? 400_000
      state.bitrate = recorderOptions.videoBitsPerSecond ?? 0
    }
    start(timeslice) {
      this.state = 'recording'
      state.timeslice = timeslice
      queueMicrotask(() => this.onstart?.())
      if (state.stopUnexpectedly) queueMicrotask(() => {
        this.state = 'inactive'
        this.onstop?.()
      })
    }
    stop() {
      if (this.state === 'inactive') return
      this.state = 'inactive'
      this.ondataavailable?.({ data: new Blob([new Uint8Array(this.outputSize)], { type: this.mimeType }) })
      this.onstop?.()
    }
  }

  class FakeHTMLCanvasElement extends FakeCanvas {}
  Object.defineProperty(FakeHTMLCanvasElement.prototype, 'captureStream', { value: FakeCanvas.prototype.captureStream })

  Object.assign(globalThis, {
    document: { createElement: (name) => name === 'video' ? new FakeVideo() : new FakeHTMLCanvasElement() },
    window: {
      setTimeout,
      clearTimeout,
      requestAnimationFrame(callback) {
        state.rafCount++
        return setTimeout(() => {
          if (!state.endedDispatched && !state.stopUnexpectedly) {
            state.endedDispatched = true
            state.video.currentTime = state.video.duration
            state.video.ended = true
            state.video.dispatchEvent(new Event('ended'))
          }
          callback(performance.now())
        }, 0)
      },
      cancelAnimationFrame: clearTimeout,
    },
    HTMLCanvasElement: FakeHTMLCanvasElement,
    HTMLMediaElement: { HAVE_CURRENT_DATA: 2 },
    MediaRecorder: FakeRecorder,
  })

  try { return await run(state) }
  finally {
    for (const name of names) {
      const descriptor = original.get(name)
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else delete globalThis[name]
    }
  }
}

test('适配卡片尺寸并回退到下一个可构造的编码格式', async () => {
  await withFakeBrowser({ rejectMime: 'video/mp4;codecs=avc1.42E01E', outputSize: 400_000 }, async (state) => {
    const source = new File([new Uint8Array(1_000_000)], 'preview.mov', { type: 'video/quicktime' })
    const result = await optimizeCardVideo(source)

    assert.equal(result.transcoded, true)
    assert.equal(result.extension, '.mp4')
    assert.equal(result.width, 640)
    assert.equal(result.height, 360)
    assert.equal(result.cacheable, true)
    assert.equal(result.outputSize, 400_000)
    assert.equal(state.captureFps, 24)
    assert.equal(state.recorderCount, 2)
    assert.ok(state.drawCount <= 2, '只在目标帧率附近绘制，不应按每次 rAF 重复缩放画面')
    assert.equal(state.trackStopped, true)
  })
})

test('竖屏素材按封面可见区域缩放并保留画幅比例', async () => {
  await withFakeBrowser({ width: 720, height: 1280, outputSize: 400_000 }, async (state) => {
    const source = new File([new Uint8Array(1_000_000)], 'portrait.mov', { type: 'video/quicktime' })
    const result = await optimizeCardVideo(source)
    assert.equal(result.width, 360)
    assert.equal(result.height, 640)
    assert.equal(state.captureFps, 24)
  })
})

test('可用时按解码帧调度，避免高刷新率屏幕上空转轮询', async () => {
  await withFakeBrowser({ useVideoFrameCallback: true, outputSize: 400_000 }, async (state) => {
    const source = new File([new Uint8Array(1_000_000)], 'preview.mov', { type: 'video/quicktime' })
    await optimizeCardVideo(source)
    assert.ok(state.videoFrameCallbackCount >= 1)
    assert.equal(state.rafCount, 0)
  })
})

test('30fps 源按时间累积抽帧到接近 24fps，不误降到 15fps', async () => {
  const frameTimes = Array.from({ length: 121 }, (_, index) => index / 30)
  await withFakeBrowser({ useVideoFrameCallback: true, frameTimes, outputSize: 400_000 }, async (state) => {
    const source = new File([new Uint8Array(1_000_000)], 'preview.mov', { type: 'video/quicktime' })
    await optimizeCardVideo(source)
    assert.ok(state.drawCount >= 94 && state.drawCount <= 100, `预期约 96 个输出帧，实际画布绘制 ${state.drawCount} 次：${JSON.stringify(state.drawTimes.slice(0, 12))}`)
  })
})

test('解码帧调度接口异常时退回动画帧，转码仍能结束', async () => {
  await withFakeBrowser({ useVideoFrameCallback: true, throwVideoFrameSchedule: true, outputSize: 400_000 }, async (state) => {
    const source = new File([new Uint8Array(1_000_000)], 'preview.mov', { type: 'video/quicktime' })
    const result = await optimizeCardVideo(source)
    assert.equal(result.transcoded, true)
    assert.ok(state.rafCount > 0)
  })
})

test('短预览采用更短的数据分段，避免先结束后输出空文件', async () => {
  await withFakeBrowser({ duration: 0.35, outputSize: 100_000 }, async (state) => {
    const source = new File([new Uint8Array(500_000)], 'short.mp4', { type: 'video/mp4' })
    const result = await optimizeCardVideo(source)
    assert.equal(result.transcoded, true)
    assert.equal(result.outputSize, 100_000)
    assert.equal(state.timeslice, 100)
    assert.equal(state.trackStopped, true)
  })
})

test('已满足封面尺寸和码率的 MP4 直接保留，不启动编码器', async () => {
  await withFakeBrowser({ width: 320, height: 240, duration: 4 }, async (state) => {
    const source = new File([new Uint8Array(60_000)], 'small.mp4', { type: 'video/mp4' })
    const result = await optimizeCardVideo(source)
    assert.equal(result.blob, source)
    assert.equal(result.transcoded, false)
    assert.equal(result.keptOriginalBecause, 'already-suitable')
    assert.equal(state.recorderCount, 0)
  })
})

test('转码未减小体积时保留浏览器可播放的原片和真实尺寸', async () => {
  await withFakeBrowser({ outputSize: 1_500 }, async () => {
    const source = new File([new Uint8Array(1_000)], 'high-res.mp4', { type: 'video/mp4' })
    const result = await optimizeCardVideo(source)
    assert.equal(result.blob, source)
    assert.equal(result.transcoded, false)
    assert.equal(result.keptOriginalBecause, 'transcode-larger')
    assert.equal(result.width, 1280)
    assert.equal(result.height, 720)
  })
})

test('非空但时间轴损坏的转码结果回退到可播放原片', async () => {
  await withFakeBrowser({ outputDuration: 0.4, outputSize: 200_000 }, async () => {
    const source = new File([new Uint8Array(500_000)], 'game.mp4', { type: 'video/mp4' })
    const result = await optimizeCardVideo(source)
    assert.equal(result.blob, source)
    assert.equal(result.transcoded, false)
    assert.equal(result.keptOriginalBecause, 'transcode-invalid')
  })
})

test('编码时长有一个可接受的小误差时仍使用压缩版', async () => {
  await withFakeBrowser({ outputDuration: 3.85, outputSize: 200_000 }, async () => {
    const source = new File([new Uint8Array(500_000)], 'game.mp4', { type: 'video/mp4' })
    const result = await optimizeCardVideo(source)
    assert.equal(result.transcoded, true)
    assert.equal(result.outputSize, 200_000)
  })
})

test('容器时长正常但末尾无法解码时保留浏览器可播放原片', async () => {
  await withFakeBrowser({ outputTailUndecodable: true, outputSize: 200_000 }, async () => {
    const source = new File([new Uint8Array(500_000)], 'game.mp4', { type: 'video/mp4' })
    const result = await optimizeCardVideo(source)
    assert.equal(result.blob, source)
    assert.equal(result.keptOriginalBecause, 'transcode-invalid')
  })
})

test('非浏览器友好的源片拒绝时间轴损坏的转码文件', async () => {
  await withFakeBrowser({ outputDuration: 0.4, outputSize: 200_000 }, async (state) => {
    const source = new File([new Uint8Array(500_000)], 'game.mov', { type: 'video/quicktime' })
    await assert.rejects(optimizeCardVideo(source), /时间轴不完整/)
    assert.equal(state.trackStopped, true)
  })
})

test('长视频按 Worker 缓存预算降低目标码率', async () => {
  await withFakeBrowser({ duration: 600, outputSize: 1_000_000 }, async (state) => {
    const source = new File([new Uint8Array(100_000_000)], 'long.mov', { type: 'video/quicktime' })
    await optimizeCardVideo(source)
    assert.equal(state.bitrate, Math.floor((30 * 1024 * 1024 * 8) / 600))
  })
})

test('低分辨率视频按像素预算编码，不套用过高的通用最低码率', async () => {
  await withFakeBrowser({ width: 320, height: 240, duration: 4, outputSize: 100_000 }, async (state) => {
    const source = new File([new Uint8Array(500_000)], 'low-res.mp4', { type: 'video/mp4' })
    await optimizeCardVideo(source)
    assert.equal(state.bitrate, Math.round(320 * 240 * 2.2))
    assert.ok(state.bitrate < 300_000)
  })
})

test('画面解码异常立即失败并释放媒体轨道', async () => {
  await withFakeBrowser({ drawFails: true }, async (state) => {
    const source = new File([new Uint8Array(1_000_000)], 'broken.mov', { type: 'video/quicktime' })
    await assert.rejects(optimizeCardVideo(source), /读取视频画面失败/)
    assert.equal(state.trackStopped, true)
  })
})

test('编码器提前停止时拒绝不完整视频，而不是误上传', async () => {
  await withFakeBrowser({ stopUnexpectedly: true }, async (state) => {
    const source = new File([new Uint8Array(1_000_000)], 'interrupted.mov', { type: 'video/quicktime' })
    await assert.rejects(optimizeCardVideo(source), /提前停止/)
    assert.equal(state.trackStopped, true)
  })
})
