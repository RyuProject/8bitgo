export interface BuiltinWebGame {
  entry: string
  languageEntries?: Readonly<Record<string, string>>
  defaultLanguage?: string
  preferLanguageEntries?: boolean
  title: string
  isolated: boolean
  /** 游戏详情页 ROM 语言下拉框可选的专用启动入口。 */
  romLanguages?: Readonly<Partial<Record<string, string>>>
  /** 需要离开站内播放器、从用户点击时直接打开的新标签页地址。 */
  externalLaunchUrl?: string
}

export const BUILTIN_WEB_GAMES: Readonly<Record<string, BuiltinWebGame>>
export function builtinWebGameFor(slug: string | undefined): BuiltinWebGame | undefined
export function builtinWebGameEntryFor(slug: string | undefined, language?: string | null): string | undefined
