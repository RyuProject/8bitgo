/**
 * 某些 Android WebView 在禁用或隔离站点存储时会让 localStorage 返回 null，
 * 另一些则会在读取存储属性或 getItem 时抛异常；SRAM 是可选恢复数据，不能因此中断整局启动。
 */
type StorageReader = Pick<Storage, 'getItem'>

export function readGbaJs2StorageValue(
  key: string,
  getStorage: () => StorageReader | null = () => window.localStorage,
): string | null {
  try {
    return getStorage()?.getItem(key) ?? null
  } catch {
    return null
  }
}
