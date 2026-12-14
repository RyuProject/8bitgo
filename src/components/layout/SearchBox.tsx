/**
 * 顶栏搜索框（带联想下拉）。
 *
 * 几个不太显眼但很要命的点：
 *   - 防抖：不防抖的话「塞尔达」三个字会打出三次请求，而且中文输入法每个候选字都算一次
 *   - 竞态：先发的请求可能后到。只认最后一次输入的结果，否则用户会看到自己两个字前的联想
 *   - 输入法：合成中（compositionstart ~ end）不发请求，拼音打到一半的 "s"、"se" 没有意义
 */
import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { cx } from '@/lib/format'
import { useT } from '@/services/i18n'
import { gameTitle, platformLabel } from '@/services/i18nData'
import { useLang } from '@/services/lang'
import { fetchSuggest, rememberSearch, recentSearches, clearRecentSearches, searchEnabled, type SuggestItem } from '@/services/search'
import { coverImageUrl, mediaAssetUrl } from '@/services/gameMedia'

const DEBOUNCE_MS = 200

interface Props {
  className?: string
  full?: boolean
  onSubmitted?: () => void
}

export function SearchBox({ className, full, onSubmitted }: Props) {
  const t = useT()
  const lang = useLang()
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const [value, setValue] = useState(params.get('q') ?? '')
  const [items, setItems] = useState<SuggestItem[]>([])
  const [recent, setRecent] = useState<string[]>([])
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(-1)
  const [loading, setLoading] = useState(false)
  const boxRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  /** 最后一次真正发出去的查询，用来丢掉迟到的响应 */
  const latest = useRef('')
  const composing = useRef(false)
  /**
   * 输入法合成结束时 +1。合成结束后 value 往往和合成中最后一次 onChange 一模一样，
   * 光靠 setValue(同一个字符串) 不会重跑下面的查询 effect —— 防抖计时器又恰好在合成中触发过、
   * 直接 return 了，结果建议永远不出来、loading 一直挂着。
   */
  const [imeTick, setImeTick] = useState(0)

  useEffect(() => {
    setValue(params.get('q') ?? '')
  }, [params])

  /*
    右侧的快捷键提示照设计稿画「⌘ K」，所以 ⌘K / Ctrl+K 必须真的能聚焦搜索框 ——
    画一个按了没反应的快捷键，比不画还误导人。
    只有桌面那一份注册：顶栏同时挂着桌面 / 移动两个搜索框，移动那份（full）在桌面宽度下
    是隐藏的；反过来窄屏时桌面那份 display:none，offsetParent 为 null，也不抢。
  */
  const [isMac, setIsMac] = useState(true)
  useEffect(() => {
    if (full) return
    // SSR 和首帧一律按 Mac 画 ⌘，水合后再按真实平台改成 Ctrl，避免水合不一致。
    const nav = navigator as Navigator & { userAgentData?: { platform?: string } }
    const platform = nav.userAgentData?.platform || nav.platform || nav.userAgent
    setIsMac(/mac|iphone|ipad|ipod/i.test(platform))
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.altKey || e.shiftKey) return
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'k') return
      const input = inputRef.current
      if (!input || input.offsetParent === null) return
      e.preventDefault()
      input.focus()
      input.select()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [full])

  // 点外面关掉
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (!boxRef.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [open])

  // 防抖查询
  // 下拉没打开就不查：顶栏同时挂着桌面 / 移动两个搜索框，带 ?q= 进来时两个都会各查一遍。
  useEffect(() => {
    const q = value.trim()
    latest.current = q
    if (!q || !searchEnabled() || !open) {
      setItems([])
      setLoading(false)
      return
    }
    setLoading(true)
    const timer = window.setTimeout(() => {
      if (composing.current) return
      void fetchSuggest(q)
        .then((list) => {
          // 迟到的响应直接丢：用户可能已经又打了两个字
          if (latest.current !== q) return
          setItems(list)
          setActive(-1)
        })
        .catch(() => {
          if (latest.current === q) setItems([])
        })
        .finally(() => {
          if (latest.current === q) setLoading(false)
        })
    }, DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [value, imeTick, open])

  const go = useCallback(
    (q: string) => {
      const text = q.trim()
      if (text) rememberSearch(text)
      setOpen(false)
      navigate(text ? `/games?q=${encodeURIComponent(text)}` : '/games')
      onSubmitted?.()
    },
    [navigate, onSubmitted],
  )

  const openGame = (item: SuggestItem) => {
    rememberSearch(value.trim())
    setOpen(false)
    navigate(`/games/${encodeURIComponent(item.slug)}`, { state: { platformId: item.platform } })
    onSubmitted?.()
  }

  const submit = (e: FormEvent) => {
    e.preventDefault()
    // 高亮着某一条时回车直达那款游戏，否则走搜索结果页
    if (active >= 0 && items[active]) openGame(items[active])
    else go(value)
  }

  const showRecent = !value.trim() && recent.length > 0
  const list = showRecent ? recent : items
  const count = list.length

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      setOpen(false)
      return
    }
    if (!open || !count) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActive((i) => (i + 1) % count)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActive((i) => (i <= 0 ? count - 1 : i - 1))
    }
  }

  const onFocus = () => {
    setRecent(recentSearches())
    setOpen(true)
  }

  return (
    <div ref={boxRef} className={cx('relative', className)}>
      {/*
        设计稿（Figma 5779:561 / 5779:2690）是两层：外面一圈 46px 高的浅灰底框（#f8f8f8 + #e9e9e9 描边、12px 圆角），
        里面嵌一个 36px 高的白色输入框（#dfdfdf 描边、8px 圆角、0 2px 10px 投影）。
        灰框四周离白框 5px（左边 6px，照抄稿子）：1px 描边 + 4/5px 内边距，box-sizing 下 46 − 2 − 8 正好是 36。
      */}
      <form
        onSubmit={submit}
        role="search"
        className="flex h-[46px] items-center rounded-xl border border-[#e9e9e9] bg-[#f8f8f8] py-1 pl-[5px] pr-1"
      >
        <div className="group relative h-9 min-w-0 flex-1">
          <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2" aria-hidden>
            <SearchIcon />
          </span>
          <input
            ref={inputRef}
            type="search"
            value={value}
            onChange={(e) => {
              setValue(e.target.value)
              setOpen(true)
            }}
            onFocus={onFocus}
            onKeyDown={onKeyDown}
            onCompositionStart={() => (composing.current = true)}
            onCompositionEnd={(e) => {
              composing.current = false
              // 合成结束时 value 已经是最终的字了，手动再触发一次查询
              setValue(e.currentTarget.value)
              setImeTick((n) => n + 1)
            }}
            placeholder={t.topbar.searchPlaceholder}
            aria-label={t.topbar.searchAria}
            aria-keyshortcuts={full ? undefined : 'Meta+K Control+K'}
            aria-expanded={open && count > 0}
            aria-autocomplete="list"
            role="combobox"
            autoComplete="off"
            /*
              内边距按稿子的外沿量：图标距左 12px、宽 18px、再空 8px 才是文字，即 38px；
              input 的 padding 从 1px 描边里面算起，所以写 37px。右侧给快捷键提示 / 箭头留 52px。
              聚焦态只把描边换成 #007fff（稿子 5779:2690），不再叠一圈 ring。
            */
            className="h-9 w-full rounded-lg border border-[#dfdfdf] bg-white pl-[37px] pr-[52px] text-sm tracking-[-0.1504px] text-[#171717] shadow-[0_2px_10px_0_#0000001a] outline-none transition-colors placeholder:text-[#a1a1a1] focus:border-[#007fff]"
          />
          {/*
            没聚焦时显示快捷键提示（只在桌面那份）；聚焦后换成提交箭头。用 group-focus-within
            纯 CSS 切换，不为此多一份 state。
          */}
          {!full && (
            <span
              className="pointer-events-none absolute right-3 top-1/2 hidden -translate-y-1/2 items-center gap-1 md:flex group-focus-within:hidden"
              aria-hidden
            >
              {isMac ? (
                <kbd className={kbdClass}>
                  <svg width="9" height="9" viewBox="4.5 4.5 9 9" fill="none" aria-hidden>
                    <path
                      d="M6.45455 7.90909H11.5455C12.3475 7.90909 13 7.25658 13 6.45455C13 5.65251 12.3475 5 11.5455 5C10.7434 5 10.0909 5.65251 10.0909 6.45455V11.5455C10.0909 12.3475 10.7434 13 11.5455 13C12.3475 13 13 12.3475 13 11.5455C13 10.7434 12.3475 10.0909 11.5455 10.0909H6.45455C5.65251 10.0909 5 10.7434 5 11.5455C5 12.3475 5.65251 13 6.45455 13C7.25658 13 7.90909 12.3475 7.90909 11.5455V6.45455C7.90909 5.65251 7.25658 5 6.45455 5C5.65251 5 5 5.65251 5 6.45455C5 7.25658 5.65251 7.90909 6.45455 7.90909Z"
                      stroke="#525252"
                      strokeWidth="0.75"
                    />
                  </svg>
                </kbd>
              ) : (
                <kbd className={cx(kbdClass, 'w-auto px-1')}>Ctrl</kbd>
              )}
              <kbd className={kbdClass}>K</kbd>
            </span>
          )}
          <button
            type="submit"
            aria-label={t.topbar.search}
            tabIndex={-1}
            /*
              Safari 点按钮不会把焦点给按钮：mousedown 一下输入框失焦，focus-within 消失，
              箭头在 click 落下之前就藏起来了。按下时阻止默认行为，焦点留在输入框上。
            */
            onMouseDown={(e) => e.preventDefault()}
            className="absolute right-1.5 top-1/2 hidden h-7 -translate-y-1/2 items-center rounded px-1.5 text-sm font-bold leading-[15px] text-[#525252] hover:text-[#171717] group-focus-within:flex"
          >
            <span aria-hidden>→</span>
          </button>
        </div>
      </form>

      {open && (count > 0 || (Boolean(value.trim()) && !loading)) && (
        <div
          role="listbox"
          className="absolute left-0 right-0 top-full z-50 mt-2 overflow-hidden rounded-xl border border-line bg-surface shadow-2xl"
        >
          {showRecent && (
            <div className="flex items-center justify-between border-b border-line px-3 py-1.5 text-[11px] text-muted">
              <span>{t.topbar.searchRecent}</span>
              <button
                type="button"
                className="hover:text-fg"
                onClick={() => {
                  clearRecentSearches()
                  setRecent([])
                }}
              >
                {t.topbar.searchClear}
              </button>
            </div>
          )}

          {showRecent
            ? recent.map((q, i) => (
                <button
                  key={q}
                  type="button"
                  role="option"
                  aria-selected={i === active}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => go(q)}
                  className={cx(
                    'flex w-full items-center gap-2 px-3 py-2 text-left text-sm',
                    i === active ? 'bg-brand-soft text-fg' : 'text-muted hover:bg-white/5',
                  )}
                >
                  <span className="text-dim" aria-hidden>
                    ↺
                  </span>
                  <span className="truncate">{q}</span>
                </button>
              ))
            : items.map((item, i) => (
                <button
                  key={item.slug}
                  type="button"
                  role="option"
                  aria-selected={i === active}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => openGame(item)}
                  className={cx(
                    'flex w-full items-center gap-3 px-3 py-2 text-left',
                    i === active ? 'bg-brand-soft' : 'hover:bg-white/5',
                  )}
                >
                  {/* 封面存的是对象 key，得先拼成公开地址，直接用会裂图 */}
                  {mediaAssetUrl(item.cover ?? '') ? (
                    <img
                      src={coverImageUrl(mediaAssetUrl(item.cover ?? ''), 96)}
                      alt=""
                      loading="lazy"
                      onError={(e) => {
                        const image = e.currentTarget
                        const original = mediaAssetUrl(item.cover ?? '')
                        if (original && image.src !== original) image.src = original
                        else image.style.visibility = 'hidden'
                      }}
                      className="h-9 w-9 shrink-0 rounded bg-white/5 object-cover"
                    />
                  ) : (
                    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded bg-white/5 text-lg" aria-hidden>
                      {item.icon || '🎮'}
                    </span>
                  )}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm text-fg">{gameTitle(item, lang)}</span>
                    <span className="block truncate text-[11px] text-muted">
                      {platformLabel(t, item.platform, item.platform)}
                      {item.year ? ` · ${item.year}` : ''}
                      {gameTitle(item, lang) !== item.title ? ` · ${item.title}` : ''}
                    </span>
                  </span>
                </button>
              ))}

          {!showRecent && !count && !loading && (
            <p className="px-3 py-3 text-sm text-muted">{t.topbar.searchNoHint}</p>
          )}

          {!showRecent && count > 0 && (
            <button
              type="button"
              onClick={() => go(value)}
              className="w-full border-t border-line px-3 py-2 text-left text-xs text-brand-hover hover:bg-white/5"
            >
              {t.topbar.searchViewAll}
            </button>
          )}
        </div>
      )}
    </div>
  )
}

/** 快捷键键帽：18px 见方、#fafafa 底、#e5e5e5 描边、4px 圆角（设计稿 Kbd 组件） */
const kbdClass =
  'grid h-[18px] w-[18px] place-items-center rounded-[4px] border border-[#e5e5e5] bg-[#fafafa] font-sans text-[10px] font-bold leading-[15px] text-[#525252]'

/** 搜索图标，路径直接取自设计稿（18px，Moledao Dark Blue #858891） */
export function SearchIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 18 18" fill="#858891" aria-hidden>
      <path d="M6 14.0004C2.69178 14.0004 0 11.3084 0 8.00043C0 4.69248 2.69178 2.00043 6 2.00043C9.30871 2.00043 12 4.69199 12 7.99994C12 11.3079 9.30871 14.0004 6 14.0004ZM6 3.43089C3.48003 3.43089 1.43057 5.48067 1.43057 7.99994C1.43057 10.5192 3.48052 12.5695 6 12.5695C8.51948 12.5695 10.5694 10.5197 10.5694 7.99994C10.5694 5.48018 8.51948 3.43089 6 3.43089Z" />
      <path d="M13.7901 15.7905C13.5102 16.0704 13.052 16.0704 12.7721 15.7905L9.20993 12.228C8.93002 11.948 8.93002 11.4898 9.20993 11.2104C9.48983 10.9304 9.948 10.9304 10.2279 11.2104L13.7901 14.7729C14.07 15.0523 14.07 15.5105 13.7901 15.7905Z" />
    </svg>
  )
}
