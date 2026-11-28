import test from 'node:test'
import assert from 'node:assert/strict'
import { optimizeCardVideo } from '../src/lib/videoTranscode.ts'

async function withFakeBrowser(options, run) {
  const names = ['document', 'window', 'HTMLCanvasElement', 'HTMLMediaElement', 'MediaRecorder']
  const original = new Map(names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]))
  const state = { ...options, recorderCount: 0, drawCount: 0, trackStopped: false, video: null, bitrate: 0 }

  class FakeVideo extends EventTarget {
    constructor() {
      super()
      this.videoWidth = state.width ?? 1280
      this.videoHeight = state.height ?? 720
      this.duration = state.duration ?? 4
      this.currentTime = 0
      this.readyState = 2
      this.ended = false
      this.src = ''
      state.video = this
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
    start() {
      this.state = 'recording'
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

test('已满足封面尺寸和码率的 MP4 直接保留，不启动编码器', async () => {
  await withFakeBrowser({ width: 320, height: 240, duration: 4 }, async (state) => {
    const source = new File([new Uint8Array(100_000)], 'small.mp4', { type: 'video/mp4' })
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

test('长视频按 Worker 缓存预算降低目标码率', async () => {
  await withFakeBrowser({ duration: 600, outputSize: 1_000_000 }, async (state) => {
    const source = new File([new Uint8Array(100_000_000)], 'long.mov', { type: 'video/quicktime' })
    await optimizeCardVideo(source)
    assert.equal(state.bitrate, Math.floor((30 * 1024 * 1024 * 8) / 600))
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
