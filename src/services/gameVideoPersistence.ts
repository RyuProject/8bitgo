type VideoBinding = { video?: string | null }

function cleanVideoBinding(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

/** PUT 返回成功不代表旧后端一定保存了新字段；视频绑定必须与数据库回读值一致才可关闭编辑器。 */
export async function saveGameWithVideoReadback<T extends VideoBinding>(
  requestedVideo: string | null | undefined,
  write: () => Promise<T>,
): Promise<T> {
  const saved = await write()
  if (cleanVideoBinding(requestedVideo) !== cleanVideoBinding(saved?.video)) {
    throw new Error('服务端未确认保存卡片视频地址；编辑内容仍保留，请检查服务端版本或数据库后重试。')
  }
  return saved
}
