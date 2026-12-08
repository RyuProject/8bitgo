#!/usr/bin/env node
/** 直播自适应画质的纯逻辑回归测试。跑：npm run test:live-quality */
import assert from 'node:assert/strict'
import {
  initialLiveQualityState,
  observeLiveQuality,
  shouldAcceptLiveQualityFeedback,
  tuningForLiveTier,
} from '../src/emulator/liveAdaptiveQuality.ts'
import { applyTuning } from '../src/emulator/videoTuning.ts'
import { inboundRtpByteCounts, isAudioRtpStat, isVideoRtpStat, LiveCandidateRouteTracker, observeLiveCandidateRoute, selectedCandidatePairId, selectedCandidatePairInfo, selectedCandidateRttMs } from '../src/emulator/liveStats.ts'

let passed = 0
const check = (name, fn) => {
  fn()
  passed++
  console.log(`  ok  ${name}`)
}

const good = { loss: 0.002, rttMs: 45, fps: 30, kbps: 1400 }
const bad = { loss: 0.06, rttMs: 520, fps: 17, kbps: 430 }
const severe = { loss: 0.18, rttMs: 1100, fps: 8, kbps: 120 }

check('弱网恢复时换路反馈可越过普通冷却，且换路提示仍单独限流', () => {
  assert.equal(shouldAcceptLiveQualityFeedback(2_000, 1_000, 0, true), true, '换路提示不能被刚收到的普通样本吞掉')
  assert.equal(shouldAcceptLiveQualityFeedback(2_500, 2_000, 2_000, true), false, '已收一份换路提示后仍受独立冷却保护')
  assert.equal(shouldAcceptLiveQualityFeedback(2_500, 2_000, 0, false), false, '普通反馈仍遵守 3 秒总限额')
  assert.equal(shouldAcceptLiveQualityFeedback(5_000, 2_000, 2_000, false), true, '普通反馈冷却期结束后恢复接收')
  assert.equal(shouldAcceptLiveQualityFeedback(5_500, 5_000, 2_000, true), true, '独立换路限额已过时，新换路可优先上报')
})

check('兼容只提供 mediaType 的 WebRTC 实现', () => {
  assert.equal(isVideoRtpStat({ type: 'inbound-rtp', mediaType: 'video' }, 'inbound-rtp'), true)
  assert.equal(isVideoRtpStat({ type: 'inbound-rtp', kind: 'audio' }, 'inbound-rtp'), false)
  assert.equal(isAudioRtpStat({ type: 'inbound-rtp', mediaType: 'audio' }, 'inbound-rtp'), true)
})

check('SRS 静止视频仍有音频 RTP 时不算整条流断流', () => {
  const bytes = inboundRtpByteCounts([
    { type: 'inbound-rtp', kind: 'video', bytesReceived: 0 },
    { type: 'inbound-rtp', kind: 'audio', bytesReceived: 384 },
    { type: 'outbound-rtp', kind: 'audio', bytesReceived: 9_000 },
    { type: 'inbound-rtp', kind: 'unknown', bytesReceived: 500 },
  ])
  assert.deepEqual(bytes, { totalBytes: 384, videoBytes: 0, hasAudioStats: true })
  assert.ok(bytes.totalBytes > 0, '静止画面期间的音频字节应阻止 SRS 静默看门狗重连')
})

check('没有音频 RTP 统计时不把缺失字段当作断流证据', () => {
  assert.deepEqual(inboundRtpByteCounts([{ type: 'inbound-rtp', kind: 'video', bytesReceived: 100 }]), {
    totalBytes: 100,
    videoBytes: 100,
    hasAudioStats: false,
  })
})

check('RTT 只读 transport 当前选中的 ICE 路径，不被备用路径顺序干扰', () => {
  const stats = [
    { id: 'old', type: 'candidate-pair', state: 'succeeded', nominated: true, currentRoundTripTime: 0.9 },
    { id: 'active', type: 'candidate-pair', state: 'succeeded', currentRoundTripTime: 0.045 },
    { id: 'transport', type: 'transport', selectedCandidatePairId: 'active' },
  ]
  assert.equal(selectedCandidateRttMs(stats), 45)
  assert.equal(selectedCandidatePairId(stats), 'active')
  assert.equal(selectedCandidateRttMs([{ type: 'candidate-pair', state: 'succeeded', nominated: true, currentRoundTripTime: 0.12 }]), 120)
  assert.equal(selectedCandidateRttMs([
    { id: 'old', type: 'candidate-pair', state: 'succeeded', nominated: true, currentRoundTripTime: 0.9 },
    { id: 'new', type: 'candidate-pair', state: 'in-progress' },
    { type: 'transport', selectedCandidatePairId: 'new' },
  ]), 0, '当前路径还没 RTT 时不能误读旧路径的已连接 RTT')
  assert.deepEqual(selectedCandidatePairInfo(stats), { id: 'active', rttMs: 45 })
})

check('新 PeerConnection 即使复用 ICE 统计 ID 也会重新建立 RTT 基线', () => {
  const tracker = new LiveCandidateRouteTracker()
  const firstPc = {}
  const reconnectedPc = {}
  assert.equal(tracker.observe(firstPc, 'CP_1', 45), false, '首条路径只是建立基线')
  assert.equal(tracker.observe(reconnectedPc, 'CP_1', 720), true, '连接对象更换本身代表路径代次变化')
  tracker.acknowledge(true)
  assert.equal(tracker.observe(reconnectedPc, 'CP_1', 730), false, '消息成功送达后不应重复提示换路')
})

check('新路径 RTT 尚未就绪或 DataChannel 未打开时保留换路提示', () => {
  const tracker = new LiveCandidateRouteTracker()
  const firstPc = {}
  const reconnectedPc = {}
  tracker.observe(firstPc, 'CP_1', 45)
  assert.equal(tracker.observe(reconnectedPc, 'CP_1', 0), false, '没有有效 RTT 时不应发无效基线')
  assert.equal(tracker.observe(reconnectedPc, 'CP_1', 620), true, '有效 RTT 到达后换路提示仍待发')
  tracker.acknowledge(false)
  assert.equal(tracker.observe(reconnectedPc, 'CP_1', 630), true, 'DataChannel 发送失败不能消费待发提示')
  tracker.acknowledge(true)
  assert.equal(tracker.observe(reconnectedPc, 'CP_1', 640), false, '发送成功后才清除提示')
})

check('同一 PeerConnection 换 ICE 路径后等到新路径 RTT 再通知', () => {
  const tracker = new LiveCandidateRouteTracker()
  const pc = {}
  tracker.observe(pc, 'CP_1', 45)
  assert.equal(tracker.observe(pc, 'CP_2', 0), false)
  assert.equal(tracker.observe(pc, 'CP_2', 310), true)
})

check('SRS 的 ICE 换路不会触发或污染点对点质量反馈', () => {
  const tracker = new LiveCandidateRouteTracker()
  const oldSrsPc = {}
  const newSrsPc = {}
  assert.equal(observeLiveCandidateRoute('srs', tracker, oldSrsPc, 'srs-old', 45), false)
  assert.equal(observeLiveCandidateRoute('srs', tracker, newSrsPc, 'srs-new', 720), false)
  assert.equal(observeLiveCandidateRoute('p2p', tracker, newSrsPc, 'p2p-first', 720), false, '切到 P2P 后必须从实际 P2P 路径建立基线')
  assert.equal(observeLiveCandidateRoute('p2p', tracker, {}, 'p2p-after-reconnect', 760), true, 'P2P 真换路仍需重建 RTT 基线')
})

check('普通网络波动要连续两轮才降档', () => {
  let s = initialLiveQualityState(0)
  s = observeLiveQuality(s, { bandwidthLimited: false, expectedFps: 30, sample: bad }, 5_000)
  assert.equal(s.tier, 'high')
  s = observeLiveQuality(s, { bandwidthLimited: false, expectedFps: 30, sample: bad }, 10_000)
  assert.equal(s.tier, 'balanced')
})

check('严重弱网一轮降一档，但不会一步从高清砸到最低', () => {
  let s = initialLiveQualityState(0)
  s = observeLiveQuality(s, { bandwidthLimited: false, expectedFps: 30, sample: severe }, 5_000)
  assert.equal(s.tier, 'balanced')
  s = observeLiveQuality(s, { bandwidthLimited: false, expectedFps: 24, sample: severe }, 10_000)
  assert.equal(s.tier, 'low')
})

check('发送端带宽判定在旧观众不回报统计时仍能降档', () => {
  let s = initialLiveQualityState(0)
  s = observeLiveQuality(s, { bandwidthLimited: true, expectedFps: 30 }, 5_000)
  s = observeLiveQuality(s, { bandwidthLimited: true, expectedFps: 30 }, 10_000)
  assert.equal(s.tier, 'balanced')
})

check('恢复必须连续六轮干净样本，防止弱网边缘来回跳', () => {
  let s = { ...initialLiveQualityState(0), tier: 'low', lastChangeAt: 0 }
  for (let i = 1; i <= 5; i++) s = observeLiveQuality(s, { bandwidthLimited: false, expectedFps: 18, sample: good }, i * 5_000)
  assert.equal(s.tier, 'low')
  s = observeLiveQuality(s, { bandwidthLimited: false, expectedFps: 18, sample: good }, 30_000)
  assert.equal(s.tier, 'balanced')
})

check('中性或缺失样本不会凭空升档', () => {
  let s = { ...initialLiveQualityState(0), tier: 'low' }
  for (let i = 0; i < 20; i++) s = observeLiveQuality(s, { bandwidthLimited: false, expectedFps: 18 }, 30_000 + i * 5_000)
  assert.equal(s.tier, 'low')
})

check('跨洋高延迟但不丢包的链路保持高清，不因 RTT 绝对值降档', () => {
  // 大陆主播 → 美西 TURN → 观众：空载 RTT 700ms 是常态（2026-10-27 线上实测 726ms）
  const far = { loss: 0.002, rttMs: 700, fps: 30, kbps: 1400 }
  let s = initialLiveQualityState(0)
  for (let i = 1; i <= 10; i++) s = observeLiveQuality(s, { bandwidthLimited: false, expectedFps: 30, sample: far }, i * 5_000)
  assert.equal(s.tier, 'high')
})

check('高延迟链路降档后网络恢复能升回来（以前 RTT ≥ 250ms 永远升不回）', () => {
  const far = { loss: 0.002, rttMs: 700, fps: 18, kbps: 900 }
  let s = { ...initialLiveQualityState(0), tier: 'low', lastChangeAt: 0 }
  for (let i = 1; i <= 7; i++) s = observeLiveQuality(s, { bandwidthLimited: false, expectedFps: 18, sample: far }, i * 5_000)
  assert.equal(s.tier, 'balanced')
})

check('RTT 比链路自己的基线涨上去（码率塞满队列）照样降档', () => {
  let s = initialLiveQualityState(0)
  s = observeLiveQuality(s, { bandwidthLimited: false, expectedFps: 30, sample: { loss: 0, rttMs: 300, fps: 30, kbps: 1400 } }, 5_000)
  s = observeLiveQuality(s, { bandwidthLimited: false, expectedFps: 30, sample: { loss: 0, rttMs: 900, fps: 30, kbps: 1400 } }, 10_000)
  assert.equal(s.tier, 'balanced', '排队 600ms 是严重拥塞，一轮就该降')
})

check('ICE 换到新路径时立即重建 RTT 基线，不因旧基线误降档', () => {
  let s = initialLiveQualityState(0)
  s = observeLiveQuality(s, { bandwidthLimited: false, expectedFps: 30, sample: { loss: 0, rttMs: 50, fps: 30, kbps: 1400 } }, 5_000)
  s = observeLiveQuality(s, { bandwidthLimited: false, expectedFps: 30, sample: { loss: 0, rttMs: 700, fps: 30, kbps: 1400, routeChanged: true } }, 10_000)
  assert.equal(s.tier, 'high', '路径变化期间清零 RTT 队列判断')
  assert.equal(s.baseRttMs, 700, '新路径 RTT 应立即成为基线，而不是等数分钟漂移')
  assert.equal(s.goodStreak, 0, '换路样本不应同时被当作可升档的稳定样本')
  s = observeLiveQuality(s, { bandwidthLimited: false, expectedFps: 30, sample: { loss: 0, rttMs: 1_000, fps: 30, kbps: 1400 } }, 15_000)
  assert.equal(s.tier, 'high', '普通拥塞仍需要连续两个样本，避免单轮噪声降档')
  s = observeLiveQuality(s, { bandwidthLimited: false, expectedFps: 30, sample: { loss: 0, rttMs: 1_000, fps: 30, kbps: 1400 } }, 20_000)
  assert.equal(s.tier, 'balanced', '同一路径后续 RTT 队列增长仍必须触发降档')
})

check('ICE 换路时仍保留真实丢包降档保护', () => {
  let s = { ...initialLiveQualityState(0), tier: 'balanced', baseRttMs: 50 }
  s = observeLiveQuality(s, { bandwidthLimited: false, expectedFps: 30, sample: { loss: 0.12, rttMs: 700, fps: 30, kbps: 1400, routeChanged: true } }, 5_000)
  assert.equal(s.tier, 'low', '换路重置 RTT 时不能忽略严重丢包')
})

const retro = {
  maxBitrate: 1_000_000,
  maxFramerate: 30,
  degradationPreference: 'maintain-resolution',
  contentHint: 'detail',
  retro: true,
  preserveResolution: true,
  scaleResolutionDownBy: 4,
}
const large = { ...retro, retro: false, preserveResolution: false, maxBitrate: 6_000_000, scaleResolutionDownBy: 2, contentHint: 'motion' }

check('像素画弱网时保分辨率，优先降码率和帧率', () => {
  const q = tuningForLiveTier(retro, 'low')
  assert.equal(q.scaleResolutionDownBy, 4)
  assert.equal(q.maxFramerate, 18)
  assert.equal(q.maxBitrate, 650_000)
})

check('大画面弱网时按观众独立缩分辨率，降低主播编码负担', () => {
  const q = tuningForLiveTier(large, 'low')
  assert.equal(q.scaleResolutionDownBy, 4)
  assert.equal(q.maxFramerate, 18)
  assert.equal(q.maxBitrate, 2_520_000)
})

const flash = {
  maxBitrate: 3_600_000,
  maxFramerate: 30,
  degradationPreference: 'maintain-resolution',
  contentHint: 'detail',
  retro: false,
  preserveResolution: true,
  scaleResolutionDownBy: 1.8,
}

check('Flash 自动档弱网先降帧，不会把 Ruffle 舞台再缩一半', () => {
  const q = tuningForLiveTier(flash, 'low', 'auto')
  assert.equal(q.scaleResolutionDownBy, 1.8)
  assert.equal(q.maxFramerate, 18)
  assert.equal(q.maxBitrate, 2_340_000)
  assert.equal(q.contentHint, 'detail')
})

check('清晰档优先保分辨率并保留更多码率', () => {
  const q = tuningForLiveTier(flash, 'low', 'clear')
  assert.equal(q.scaleResolutionDownBy, 1.8)
  assert.equal(q.maxFramerate, 18)
  assert.equal(q.maxBitrate, 2_808_000)
  assert.equal(q.degradationPreference, 'maintain-resolution')
})

check('清晰档在好网络下仍显式保分辨率', () => {
  const q = tuningForLiveTier(flash, 'high', 'clear')
  assert.equal(q.scaleResolutionDownBy, flash.scaleResolutionDownBy)
  assert.equal(q.maxFramerate, flash.maxFramerate)
  assert.equal(q.maxBitrate, flash.maxBitrate)
  assert.equal(q.degradationPreference, 'maintain-resolution')
  assert.equal(q.contentHint, 'detail')
})

check('流畅档允许把矢量舞台缩小来换弱网连续性', () => {
  const q = tuningForLiveTier(flash, 'low', 'smooth')
  assert.equal(q.scaleResolutionDownBy, 3.6)
  assert.equal(q.maxFramerate, 18)
  assert.equal(q.maxBitrate, 1_512_000)
  assert.equal(q.degradationPreference, 'maintain-framerate')
})

check('流畅档在好网络下也偏向保持帧率', () => {
  const q = tuningForLiveTier(flash, 'high', 'smooth')
  assert.equal(q.scaleResolutionDownBy, flash.scaleResolutionDownBy)
  assert.equal(q.maxFramerate, flash.maxFramerate)
  assert.equal(q.maxBitrate, flash.maxBitrate)
  assert.equal(q.degradationPreference, 'maintain-framerate')
  assert.equal(q.contentHint, 'motion')
})

check('高清档完全保持基础参数，避免无端损伤画质', () => {
  assert.deepEqual(tuningForLiveTier(large, 'high'), large)
})

{
  const calls = []
  let rejectFirst
  const sender = {
    track: { kind: 'video', contentHint: '' },
    getParameters: () => ({ encodings: [{}] }),
    setParameters(params) {
      calls.push(params)
      if (calls.length === 1) return new Promise((_, reject) => { rejectFirst = reject })
      return Promise.resolve()
    },
  }
  applyTuning(sender, tuningForLiveTier(large, 'balanced'))
  applyTuning(sender, tuningForLiveTier(large, 'low'))
  assert.equal(calls.length, 1, '第一轮仍在飞时不应并发 setParameters')
  rejectFirst(new Error('协商切换期拒绝'))
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(calls.length, 2, '第一轮失败后必须继续应用等待中的最新档位')
  assert.equal(calls[1].encodings[0].maxFramerate, 18, '最终必须落在最新的低档，而不是过期的均衡档')
  passed++
  console.log('  ok  并发调档会串行并合并到最新值，单次拒绝不会丢掉最终档位')
}

console.log(`\n${passed}/${passed} 通过：直播自适应画质测试通过`)
