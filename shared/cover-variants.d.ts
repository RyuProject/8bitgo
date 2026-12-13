export declare const COVER_VARIANT_WIDTHS: readonly number[]
export declare const COVER_VARIANT_QUALITY: number
export declare function coverKeyHasVariants(key: string): boolean
export declare function coverVariantKey(key: string, width: number): string
export declare function coverVariantWidthFor(width: number): number
export declare function coverVariantUrl(url: string, width: number): string
export declare function isCoverVariantUrl(url: string): boolean
