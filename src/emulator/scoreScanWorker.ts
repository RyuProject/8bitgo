/// <reference lib="webworker" />

/**
 * 分数识别的扫描放在 Worker 里跑：SNES 一帧 128KB、GBA 288KB，几百帧的模式搜索和趋势分析
 * 在主线程上会把模拟器卡成幻灯片（模拟器和后台页面共用主线程）。
 *
 * 主线程只做两件事：定时取一份内存快照（复制件，transfer 过来不再复制），以及把管理员输入的
 * 分数作为「标记」挂在一帧上。所有状态都在这里。
 */
import { ScoreScanner, makeScanLabel, type ScanRegions, type ScanResult, type ScanWrite } from './scoreScan'
import type { ScorePlatform, ScoreRegion } from '../../shared/score-profile.js'

export type ScoreScanRequest =
  | { type: 'init'; platform: ScorePlatform; maxBytes?: number }
  | { type: 'frame'; atMs: number; regions: Partial<Record<ScoreRegion, ArrayBuffer>>; label?: string; labelValueOnly?: boolean; write?: ScanWrite }
  /** 在已经采集过的那一帧上补一个只认数值的标记（读数分叉时二选一）。 */
  | { type: 'label-at'; atMs: number; value: string }
  | { type: 'unlabel'; atMs: number }
  /** 试写后画面没反应：排除这些字节。 */
  | { type: 'reject'; region: ScoreRegion; byteOffsets: number[] }
  | { type: 'clear-rejected' }
  | { type: 'reset' }
  | { type: 'analyze'; id: number }

export interface ScoreScanLabelInfo {
  atMs: number
  display: string
}

export type ScoreScanResponse =
  | { type: 'frame'; ok: boolean; frames: number; labels: number }
  | { type: 'labels'; labels: ScoreScanLabelInfo[] }
  | { type: 'result'; id: number; result: ScanResult; labels: ScoreScanLabelInfo[]; ms: number }
  | { type: 'error'; message: string }

let scanner: ScoreScanner | null = null

const post = (message: ScoreScanResponse) => (self as DedicatedWorkerGlobalScope).postMessage(message)

function labelInfo(): ScoreScanLabelInfo[] {
  return scanner ? scanner.labels().map(({ atMs, label }) => ({ atMs, display: label.display })) : []
}

self.onmessage = (event: MessageEvent<ScoreScanRequest>) => {
  const message = event.data
  try {
    switch (message.type) {
      case 'init':
        scanner = new ScoreScanner({ platform: message.platform, maxBytes: message.maxBytes })
        return
      case 'reset':
        scanner?.reset()
        post({ type: 'labels', labels: [] })
        return
      case 'frame': {
        if (!scanner) return
        const regions: ScanRegions = {}
        for (const [region, buffer] of Object.entries(message.regions) as Array<[ScoreRegion, ArrayBuffer]>) {
          regions[region] = new Uint8Array(buffer)
        }
        const label = message.label ? makeScanLabel(message.label, message.labelValueOnly) : null
        const ok = scanner.addFrame(regions, message.atMs, label, message.write ?? null)
        post({ type: 'frame', ok, frames: scanner.frameCount, labels: scanner.labelCount })
        if (label) post({ type: 'labels', labels: labelInfo() })
        return
      }
      case 'label-at':
        if (!scanner?.setLabelAt(message.atMs, makeScanLabel(message.value, true))) {
          post({ type: 'error', message: '那一刻的内存已经清掉了，等下一次分数变化再选。' })
          return
        }
        post({ type: 'labels', labels: labelInfo() })
        return
      case 'reject':
        scanner?.reject(message.region, message.byteOffsets)
        post({ type: 'labels', labels: labelInfo() })
        return
      case 'clear-rejected':
        scanner?.clearRejected()
        post({ type: 'labels', labels: labelInfo() })
        return
      case 'unlabel':
        scanner?.setLabelAt(message.atMs, null)
        post({ type: 'labels', labels: labelInfo() })
        return
      case 'analyze': {
        if (!scanner) return
        const started = performance.now()
        const result = scanner.analyze()
        post({ type: 'result', id: message.id, result, labels: labelInfo(), ms: Math.round(performance.now() - started) })
        return
      }
    }
  } catch (error) {
    post({ type: 'error', message: error instanceof Error ? error.message : String(error) })
  }
}
