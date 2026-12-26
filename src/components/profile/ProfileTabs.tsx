import { useLayoutEffect, useRef } from 'react'

interface Props<T extends string> {
  tabs: Array<{ id: T; label: string }>
  active: T
  label: string
  onChange: (tab: T) => void
}

/** 所有按钮共用一个滑块，切换时才能连续移动并随文字宽度伸缩。 */
export function ProfileTabs<T extends string>({ tabs, active, label, onChange }: Props<T>) {
  const listRef = useRef<HTMLDivElement>(null)
  const indicatorRef = useRef<HTMLSpanElement>(null)

  useLayoutEffect(() => {
    const list = listRef.current
    const indicator = indicatorRef.current
    if (!list || !indicator) return

    const position = () => {
      const button = list.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')
      if (!button) return
      const listRect = list.getBoundingClientRect()
      const buttonRect = button.getBoundingClientRect()
      const left = buttonRect.left - listRect.left - list.clientLeft + list.scrollLeft
      indicator.style.width = buttonRect.width + 'px'
      indicator.style.transform = 'translateX(' + left + 'px)'
      list.dataset.indicatorReady = 'true'
    }

    position()
    // 首次定位不播放动画，后续切换才从上一次的位置开始。
    const frame = requestAnimationFrame(() => { indicator.dataset.animate = 'true' })
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(position)
    observer?.observe(list)
    list.querySelectorAll('button').forEach((button) => observer?.observe(button))
    window.addEventListener('resize', position)
    return () => {
      cancelAnimationFrame(frame)
      observer?.disconnect()
      window.removeEventListener('resize', position)
    }
  }, [active])

  return (
    <div className="profile-tabs-row">
      <div ref={listRef} role="group" aria-label={label} className="profile-tabs">
        {tabs.map((tab) => (
          <button key={tab.id} type="button" aria-pressed={active === tab.id} onClick={() => onChange(tab.id)}>
            {tab.label}
          </button>
        ))}
        <span ref={indicatorRef} className="profile-tab-indicator" aria-hidden />
      </div>
      <span className="profile-tabs-line" aria-hidden />
    </div>
  )
}
