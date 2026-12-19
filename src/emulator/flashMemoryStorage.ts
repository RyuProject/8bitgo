/** 浏览器禁用站点存储时仍保留本局进度，玩家可以导出文件。 */
export class FlashMemoryStorage implements Storage {
  private readonly data = new Map<string, string>()
  private keys: string[] | null = null
  get length(): number { return this.data.size }
  clear(): void { this.data.clear(); this.keys = null }
  getItem(key: string): string | null { return this.data.get(String(key)) ?? null }
  key(index: number): string | null {
    // 导出会顺序遍历全部槽；反复复制 Map 的键会让大存档库的遍历变成平方级。
    this.keys ??= [...this.data.keys()]
    return this.keys[index] ?? null
  }
  removeItem(key: string): void { if (this.data.delete(String(key))) this.keys = null }
  setItem(key: string, value: string): void {
    key = String(key)
    value = String(value)
    if (!this.data.has(key)) this.keys = null
    this.data.set(key, value)
  }
  [key: string]: unknown
}
