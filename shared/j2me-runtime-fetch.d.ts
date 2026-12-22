export declare function j2meRuntimeMirrorUrl(input: string | URL, pageOrigin: string): string
export declare function fetchJ2meRuntime(input: string | URL, init?: RequestInit, environment?: {
  origin?: string
  fetchImpl?: typeof fetch
  hedgeMs?: number
  timeoutMs?: number
}): Promise<Response>
