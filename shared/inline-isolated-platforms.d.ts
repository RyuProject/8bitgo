export type InlineIsolatedPlatformId = 'psp' | 'symbian' | 'psx'

export declare const INLINE_ISOLATED_PLATFORMS: readonly InlineIsolatedPlatformId[]

export function isInlineIsolatedPlatform(id: string | null | undefined): id is InlineIsolatedPlatformId
