/**
 * 麻将机的屏幕面板 —— 手机上玩 MAME 麻将机（mahjongPanel.ts）用。
 *
 * 引擎自带的街机虚拟手柄只有摇杆和按键 1–6，麻将机一颗都用不上（MAME 的麻将键只认键盘），
 * 所以适配器在这种会话里把那套收掉、声明 'mahjongPad'，播放器改画这一块。
 * 按下走 handle.mahjongPress，最终和键盘、手柄汇到同一座键盘桥上。
 *
 * 排布照实机面板：手牌 A–N（手机竖屏分两行，每颗仍有 44px 以上的命中区），
 * 下面一行吃碰杠听胡，再下面一行投币 / 开始 / 押注 / 得分 / 比倍 / 大 / 小。
 * 横屏和平板够宽，压成两行，把高度留给画面。
 *
 * 面板一律排在画面**下面**，不做浮层：手牌就画在画面底部，浮层正好把它们盖住。
 */
import { useCallback, useEffect, useRef, useState, type CSSProperties, type MouseEvent, type PointerEvent } from 'react'
import type { RuntimeHandle } from './types'
import { MAHJONG_ACTION_KEYS, MAHJONG_FLOW_KEYS, MAHJONG_TILE_KEYS, type MahjongKey } from './mahjongPanel'
import { useT } from '@/services/i18n'
import { cx } from '@/lib/format'

/** 同 TouchPad：关掉长按选字、iOS 拷贝菜单、点按高亮，按住不当成滚动 */
const PAD_STYLE: CSSProperties = {
  userSelect: 'none',
  WebkitUserSelect: 'none',
  WebkitTouchCallout: 'none',
  WebkitTapHighlightColor: 'transparent',
  touchAction: 'none',
}

interface Props {
  handle: RuntimeHandle | null
  /** 横屏手机 / 平板：压成两行。竖屏手机不传，四行 */
  wide?: boolean
}

export function MahjongPad({ handle, wide = false }: Props) {
  const t = useT()
  /*
    收起只管这一局，不落盘。麻将机没有别的触屏操作方式，以前记进 localStorage 的结果是
    误点一次「收起」，以后每一局都看不到按键。
  */
  const [hidden, setHidden] = useState(false)
  /** 每根手指按着哪颗键：多指同时按（吃 + 牌）时各松各的 */
  const pointers = useRef(new Map<number, MahjongKey>())
  const press = handle?.mahjongPress

  const release = useCallback((pointerId: number) => {
    const key = pointers.current.get(pointerId)
    if (!key) return
    pointers.current.delete(pointerId)
    // 另一根手指还按着同一颗就不松
    if (![...pointers.current.values()].includes(key)) press?.(key, false)
  }, [press])

  // 换局 / 卸载 / 收起时，手上按着的全部松开，否则「吃」会一直按着
  useEffect(() => {
    const held = pointers.current
    return () => {
      for (const key of new Set(held.values())) press?.(key, false)
      held.clear()
    }
  }, [press, hidden])

  if (!press) return null

  const btnProps = (key: MahjongKey) => ({
    onPointerDown: (e: PointerEvent<HTMLButtonElement>) => {
      e.preventDefault()
      try {
        e.currentTarget.setPointerCapture(e.pointerId)
      } catch {
        /* 部分 WebView 不支持捕获，松手照样走 pointerup */
      }
      const already = [...pointers.current.values()].includes(key)
      pointers.current.set(e.pointerId, key)
      if (!already) press(key, true)
    },
    onPointerUp: (e: PointerEvent<HTMLButtonElement>) => release(e.pointerId),
    onPointerCancel: (e: PointerEvent<HTMLButtonElement>) => release(e.pointerId),
    onLostPointerCapture: (e: PointerEvent<HTMLButtonElement>) => release(e.pointerId),
    onContextMenu: (e: MouseEvent) => e.preventDefault(),
  })

  const actionLabel: Record<(typeof MAHJONG_ACTION_KEYS)[number], string> = {
    chi: t.keymap.mjChi,
    pon: t.keymap.mjPon,
    kan: t.keymap.mjKan,
    reach: t.keymap.mjReach,
    ron: t.keymap.mjRon,
  }
  const flowLabel: Record<(typeof MAHJONG_FLOW_KEYS)[number], string> = {
    coin: t.keymap.coin,
    start: 'Start',
    bet: t.keymap.mjBet,
    score: t.keymap.mjScore,
    double: t.keymap.mjDouble,
    big: t.keymap.mjBig,
    small: t.keymap.mjSmall,
  }

  const key =
    'pointer-events-auto select-none touch-none flex min-h-11 items-center justify-center rounded-lg ' +
    'border border-white/25 bg-white/10 px-1 font-semibold text-white/90 active:border-brand active:bg-brand/70'

  const tiles = (keys: readonly MahjongKey[]) => (
    <div className="grid gap-1" style={{ gridTemplateColumns: `repeat(${keys.length}, minmax(0, 1fr))` }}>
      {keys.map((k) => (
        <button key={k} type="button" aria-label={`${t.keymap.mjTiles} ${k.toUpperCase()}`} className={cx(key, 'font-mono text-base')} style={PAD_STYLE} {...btnProps(k)}>
          {k.toUpperCase()}
        </button>
      ))}
    </div>
  )

  const actions = MAHJONG_ACTION_KEYS.map((k) => (
    <button
      key={k}
      type="button"
      className={cx(key, wide ? 'text-sm' : 'text-base', k === 'ron' && 'border-red-300/50 bg-red-500/25')}
      style={PAD_STYLE}
      {...btnProps(k)}
    >
      {actionLabel[k]}
    </button>
  ))
  const flow = MAHJONG_FLOW_KEYS.map((k) => (
    <button
      key={k}
      type="button"
      className={cx(key, 'text-[11px] leading-tight', (k === 'coin' || k === 'start') && 'border-brand/50')}
      style={PAD_STYLE}
      {...btnProps(k)}
    >
      {flowLabel[k]}
    </button>
  ))

  const tool = 'pointer-events-auto flex items-center justify-center rounded-lg border border-white/20 bg-white/10 text-white/80'
  const hide = (
    <button type="button" onClick={() => setHidden(true)} aria-label={t.player.padMap.hide} className={cx(tool, wide ? 'min-h-11 text-sm' : 'min-h-9 px-3 text-[11px]')} style={PAD_STYLE}>
      {wide ? '▾' : <>▾ {t.player.padMap.hide}</>}
    </button>
  )

  return (
    <div
      role="group"
      aria-label={t.keymap.mjTiles}
      data-testid="mahjong-pad"
      className="relative z-20 w-full shrink-0 border-t border-white/10 bg-black px-2 pt-1.5"
      style={{ ...PAD_STYLE, paddingBottom: 'max(0.5rem, env(safe-area-inset-bottom))' }}
    >
      {hidden ? (
        <button
          type="button"
          onClick={() => setHidden(false)}
          className="min-h-11 w-full rounded-lg border border-brand/60 bg-brand/25 text-sm font-semibold text-white"
          style={PAD_STYLE}
        >
          🀄 {t.player.padMap.show}
        </button>
      ) : wide ? (
        <div className="flex flex-col gap-1">
          {tiles(MAHJONG_TILE_KEYS)}
          <div className="grid gap-1" style={{ gridTemplateColumns: 'repeat(13, minmax(0, 1fr))' }}>
            {actions}
            {flow}
            {hide}
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-1">
          <div className="flex justify-end">
            {hide}
          </div>
          {tiles(MAHJONG_TILE_KEYS.slice(0, 7))}
          {tiles(MAHJONG_TILE_KEYS.slice(7))}
          <div className="grid grid-cols-5 gap-1">{actions}</div>
          <div className="grid grid-cols-7 gap-1">{flow}</div>
        </div>
      )}
    </div>
  )
}
