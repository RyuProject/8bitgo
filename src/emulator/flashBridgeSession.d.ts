export interface FlashBridgeSessionTarget {
  callExternalInterface?: (name: string, ...args: unknown[]) => unknown
}

export function settleFlashBridgeLogin(target: FlashBridgeSessionTarget | null): boolean

export function updateFlashBridgeSession(
  target: FlashBridgeSessionTarget | null,
  parameters: Record<string, string> | null | undefined,
): boolean
