import { useEffect, useRef, useState } from 'react'
import { cx } from '@/lib/format'
import { useT, fmt } from '@/services/i18n'
import { LANGUAGES } from '@/config/languages'
import { setLang, useLang } from '@/services/lang'

/** 地球图标 */
function GlobeIcon({ className }: { className?: string }) {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className={className} aria-hidden>
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18M12 3c2.5 2.5 3.8 5.7 3.8 9S14.5 18.5 12 21C9.5 18.5 8.2 15.3 8.2 12S9.5 5.5 12 3z" />
    </svg>
  )
}

/**
 * 语言切换器（地球）。点击弹出语言列表，切换后持久化并同步到 <html lang>，
 * 同时驱动「按语言自动选 ROM」。界面文字暂未翻译。
 */
export function LanguageSwitcher({
  className,
  align = 'right',
  tone = 'text-muted',
}: {
  className?: string
  align?: 'left' | 'right'
  /**
   * 地球按钮平时的文字色。单独成参数而不是拼进 className：两个 text-* 工具类同时出现时
   * 谁生效取决于 CSS 产物顺序，不是 class 的先后，侧栏想换成新稿的灰色只能整段替换。
   */
  tone?: string
}) {
  const t = useT()
  const lang = useLang()
  const [open, setOpen] = useState(false)
  const currentLabel = LANGUAGES.find((l) => l.code === lang)?.label ?? ''
  const boxRef = useRef<HTMLDivElement>(null)

  /*
    点外面关。以前靠一层 `fixed inset-0` 的透明遮罩，但切换器挂在侧栏 <aside> 里，
    而侧栏带 transform —— transform 会成为 fixed 子元素的包含块，那层遮罩只盖住 240px 宽的侧栏，
    点主内容区菜单关不掉。改成和 SearchBox 一样监听 document。
  */
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (!boxRef.current?.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  return (
    <div ref={boxRef} className={cx('relative', className)}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label={t.language.switch}
        aria-haspopup="menu"
        aria-expanded={open}
        title={fmt(t.language.current, { label: currentLabel })}
        className={cx('grid h-8 w-8 place-items-center rounded-lg transition hover:bg-black/5 hover:text-fg', tone)}
      >
        <GlobeIcon />
      </button>

      {open && (
        <>
          <div
            role="menu"
            className={cx(
              'absolute top-full z-50 mt-2 w-44 overflow-hidden rounded-xl border border-line bg-surface p-1.5 shadow-2xl shadow-black/20',
              align === 'right' ? 'right-0' : 'left-0',
            )}
          >
            <p className="px-2 pb-1 pt-0.5 text-[11px] font-semibold text-dim">{t.language.heading}</p>
            {LANGUAGES.map((l) => {
              const active = l.code === lang
              return (
                <button
                  key={l.code}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  onClick={() => {
                    setLang(l.code)
                    setOpen(false)
                  }}
                  className={cx(
                    'flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-sm transition',
                    active ? 'bg-brand-soft font-semibold text-fg' : 'text-muted hover:bg-black/5 hover:text-fg',
                  )}
                >
                  <span>{l.label}</span>
                  {active && (
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" aria-hidden>
                      <path d="M5 12l5 5L20 7" />
                    </svg>
                  )}
                </button>
              )
            })}
          </div>
        </>
      )}
    </div>
  )
}
