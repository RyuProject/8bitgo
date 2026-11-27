import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { Button } from '@/components/ui/Button'
import {
  clarityConfigured,
  onClarityConsentChanged,
  onOpenClarityPreferences,
  readClarityConsent,
  setClarityConsent,
  type ClarityConsent,
} from '@/services/clarity'
import { useT } from '@/services/i18n'

/**
 * Clarity 会生成会话回放与热图，因此必须在访客明确同意之后才加载远端脚本。
 * 首访横幅随 SSR 一起输出；hydration 两侧先用打开状态匹配，已有选择的浏览器在首绘前隐藏它，effect 再读状态收起。
 */
export function ClarityConsentBanner() {
  const t = useT()
  // 首屏直接由 SSR 输出：如果等 effect 读完 localStorage 才挂横幅，它会在首绘后才成为 LCP 元素。
  // 服务端与 hydration 都先认为横幅打开；已选择的访客由 index.html 的早期标记先隐藏，随后再读状态移除。
  const [open, setOpen] = useState(true)
  const [choice, setChoice] = useState<ClarityConsent | null>(null)

  useEffect(() => {
    if (!clarityConfigured()) return

    const sync = () => setChoice(readClarityConsent())
    const show = () => {
      sync()
      setOpen(true)
    }

    const stored = readClarityConsent()
    setChoice(stored)
    setOpen(stored === null)

    const offChanged = onClarityConsentChanged(sync)
    const offOpen = onOpenClarityPreferences(show)
    return () => {
      offChanged()
      offOpen()
    }
  }, [])

  if (!open || !clarityConfigured()) return null

  const choose = (next: ClarityConsent) => {
    setClarityConsent(next)
    setChoice(next)
    setOpen(false)
  }

  /*
    z-[45]：高于正文、顶栏（30）和抽屉遮罩（40），但低于移动抽屉本体（50）、站内信抽屉（60/61）、
    移动端游玩舞台（60）和所有弹窗（80）。以前和弹窗同为 z-[80] 且挂得更晚，会盖住登录表单底部、
    抽屉底部的「登录 / 注册」，以及手机游玩时舞台底部的触屏手柄。
  */
  return (
    <section
      role="region"
      aria-label={t.clarityConsent.title}
      data-clarity-consent-banner=""
      className="fixed inset-x-3 bottom-3 z-[45] mx-auto max-w-3xl rounded-3xl border-2 border-line-strong bg-surface/95 p-4 shadow-2xl backdrop-blur sm:bottom-5 sm:p-5"
    >
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <h2 className="text-sm font-black text-fg">{t.clarityConsent.title}</h2>
          <p className="mt-1 text-xs leading-relaxed text-muted">
            {t.clarityConsent.body}{' '}
            <Link to="/privacy#third-parties" className="font-bold text-brand-hover hover:underline">
              {t.clarityConsent.learnMore}
            </Link>
          </p>
          {choice !== null && <p className="mt-1 text-[11px] text-dim">{t.clarityConsent.currentChoice}</p>}
        </div>
        <div className="flex shrink-0 flex-wrap gap-2 sm:justify-end">
          <Button size="sm" variant="secondary" onClick={() => choose('denied')}>
            {t.clarityConsent.decline}
          </Button>
          <Button size="sm" onClick={() => choose('granted')}>
            {t.clarityConsent.accept}
          </Button>
        </div>
      </div>
    </section>
  )
}
