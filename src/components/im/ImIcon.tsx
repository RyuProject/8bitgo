import type { CSSProperties } from 'react'
import { cx } from '@/lib/format'
import arrowRightIcon from '@/assets/ui/im-icons/arrow-right.svg'
import arrowUpIcon from '@/assets/ui/im-icons/arrow-up.svg'
import backIcon from '@/assets/ui/im-icons/back.svg'
import chatIcon from '@/assets/ui/im-icons/chat.svg'
import closeIcon from '@/assets/ui/im-icons/close.svg'
import findPersonActiveIcon from '@/assets/ui/im-icons/find-person-active.svg'
import findPersonIcon from '@/assets/ui/im-icons/find-person.svg'
import removeIcon from '@/assets/ui/im-icons/remove.svg'
import retryIcon from '@/assets/ui/im-icons/retry.svg'
import spinnerIcon from '@/assets/ui/im-icons/spinner.svg'
import warningIcon from '@/assets/ui/im-icons/warning.svg'

/**
 * 消息抽屉里的小图标，文件是 2026-12 Figma 新稿「消息抽屉」原样导出的。
 *
 * ## 为什么单独一个文件、而且用 <img>
 *
 * ImPanel.tsx 里**不许出现 <img>**（test:avatar 守着）。那条规矩是为头像定的：头像值由对方控制，
 * 渲染成图片就是一枚「IP + 已读回执」信标。这里的图标全是打包进站点的静态文件，地址在构建期就定死，
 * 和任何人输入的数据都无关；放在这个文件里，那条测试照旧能一眼守住 ImPanel 本身。
 * 小于 4KB 的 SVG 会被 Vite 内联成 data URI，不多发请求。
 *
 * ## box 和 img 为什么不一样大
 *
 * 有几枚导出时带着描边外溢：稿子里占 14×12 的气泡图标，文件是 15×13。外层按稿子的位置占位，
 * 图片向四周各溢出半道描边 —— 和 Figma 里的摆法一致，旁边的文字不会被多挤开一像素。
 *
 * ## 两枚箭头
 *
 * 发送 / 找人按钮上的箭头在稿子里是一个加粗的「→」**字符**（找人那颗原样，发送那颗转成朝上）。
 * 直接写字符的话，箭头的粗细和上下位置取决于用户系统里哪套字体在画它 —— 实测 macOS 的苹方画出来
 * 比稿子低 2px、细一圈，Windows 的雅黑又是另一个样子。所以把稿子里那个字形导出成轮廓：
 * `at` 是字形在原来那个字符框里的位置（Figma 的渲染边界减去文本框），`mask` 表示用遮罩画、
 * 颜色跟着按钮的文字色走（空着时是浅灰，可点时是白）。
 */
type IconSpec = {
  src: string
  /** 稿子里占的位置大小 */
  box: readonly [number, number]
  /** 文件本身的大小 */
  img: readonly [number, number]
  /** 文件左上角在 box 里的位置；不写就居中 */
  at?: readonly [number, number]
  /** 用 currentColor 填色（遮罩），不用文件里的颜色 */
  mask?: boolean
}

const ICONS = {
  /** 顶栏「消息」前的对话气泡 */
  chat: { src: chatIcon, box: [14, 12], img: [15, 13] },
  /** 顶栏「按邮箱找人」：收起时只有线条，展开时带浅灰底块 */
  findPerson: { src: findPersonIcon, box: [32, 32], img: [32, 32] },
  findPersonActive: { src: findPersonActiveIcon, box: [32, 32], img: [32, 32] },
  close: { src: closeIcon, box: [18, 18], img: [18, 18] },
  back: { src: backIcon, box: [18, 18], img: [18, 18] },
  /** 反馈入口右侧的删除叉 */
  remove: { src: removeIcon, box: [14, 14], img: [14, 14] },
  /** 评论回复加载失败时「重试」前的刷新箭头 */
  retry: { src: retryIcon, box: [9, 9], img: [10.2, 10.2] },
  /** 输入框出错时右侧的红色警示 */
  warning: { src: warningIcon, box: [12, 12], img: [13.2, 13.2] },
  /** 找人按钮「查找中」的转圈（白色） */
  spinner: { src: spinnerIcon, box: [18, 18], img: [18, 18] },
  /** 找人按钮的「→」：14×20 是 14px 粗体一个字符的框 */
  arrowRight: { src: arrowRightIcon, box: [14, 20], img: [11, 9], at: [1.37, 5.7], mask: true },
  /** 发送按钮的「↑」：同一个字形转 90°，所以框也是横过来的 20×14 */
  arrowUp: { src: arrowUpIcon, box: [20, 14], img: [9, 11], at: [5.7, 2.16], mask: true },
} as const satisfies Record<string, IconSpec>

export type ImIconName = keyof typeof ICONS

export function ImIcon({ name, className }: { name: ImIconName; className?: string }) {
  const spec: IconSpec = ICONS[name]
  const { src, box, img } = spec
  const [left, top] = spec.at ?? [(box[0] - img[0]) / 2, (box[1] - img[1]) / 2]
  const place: CSSProperties = { left, top, width: img[0], height: img[1] }
  return (
    <span aria-hidden className={cx('relative block shrink-0', className)} style={{ width: box[0], height: box[1] }}>
      {spec.mask ? (
        <span
          className="absolute block bg-current"
          style={{
            ...place,
            WebkitMaskImage: `url("${src}")`,
            maskImage: `url("${src}")`,
            WebkitMaskSize: '100% 100%',
            maskSize: '100% 100%',
            WebkitMaskRepeat: 'no-repeat',
            maskRepeat: 'no-repeat',
          }}
        />
      ) : (
        <img
          src={src}
          alt=""
          width={img[0]}
          height={img[1]}
          draggable={false}
          className="absolute block max-w-none"
          style={place}
        />
      )}
    </span>
  )
}
