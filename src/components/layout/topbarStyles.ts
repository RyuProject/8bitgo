/**
 * 顶栏右侧按钮的共同外观（下载 App、消息、窄屏的搜索开关），取自 Figma 设计稿：
 * 36px 高、白底、#dfdfdf 描边、8px 圆角、0 1px 3px #0000000d 投影。
 * 单独放一个文件：Topbar 引用 ChatButton，ChatButton 再反过来从 Topbar 取样式就成了循环引用。
 */
export const topbarButton =
  'h-9 shrink-0 whitespace-nowrap rounded-lg border border-[#dfdfdf] bg-white shadow-[0_1px_3px_0_#0000000d] transition-colors hover:bg-[#fafafa] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#007fff] focus-visible:ring-offset-2'
