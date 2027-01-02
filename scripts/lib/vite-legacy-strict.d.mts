import type { Plugin } from 'vite'

export declare const LEGACY_WRAPPER: string
export declare const LEGACY_STRICT_WRAPPER: string
export declare function makeLegacyChunkStrict(code: string, fileName: string): string
export declare function legacyStrictPlugin(): Plugin
