/**
 * 侧栏几处共用的样式串（2026-12 Figma 新稿）。
 *
 * 单独成文件而不是从 Sidebar.tsx 导出：SidebarGameBoxes 是空闲时才动态加载的分块，
 * 只为几串 class 静态 import Sidebar 会在两者之间多出一条依赖，
 * 以后谁把 Sidebar 改成懒加载就会意外把它拖进同一个分块。
 */

/**
 * 分组小标题（「探索」「稍后玩」「曾经玩过」）：10px 等宽、0.5px 字距、全大写，左右 8px。
 * 用 font-pixel 而不是 text-pixel：后者自带 0.04em 字距，和这里的 tracking 都是工具类，
 * 谁生效取决于产物顺序。
 */
export const SIDEBAR_SECTION_TITLE =
  'flex items-center gap-1 px-2 font-pixel text-[10px] uppercase leading-[15px] tracking-[0.5px] text-nav-label'

/** 计数徽标的外形（18px 高、左右 6px、4px 圆角、10px 粗体）；颜色由各自的状态决定 */
export const SIDEBAR_BADGE =
  'inline-flex h-[18px] shrink-0 items-center rounded px-1.5 text-[10px] font-bold leading-[14.286px] tracking-[0.1172px] tabular-nums'
