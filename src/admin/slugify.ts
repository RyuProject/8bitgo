/**
 * 后台表单和列表共用的轻量 slug 规范化。
 * 单独放置可避免文章、ROM 管理页为一个字符串函数加载整个游戏编辑器。
 */
export function slugify(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
}
