/**
 * Standalone .NET SignalR collaboration hub is excluded in Nimi single-user delivery.
 * Preserved as a typed no-op surface so existing callers fail closed cleanly.
 */
export const HubConnectionState = {
  Disconnected: 'Disconnected'
} as const

export function getConnectionState(): string {
  return HubConnectionState.Disconnected
}

export async function ensureConnection(): Promise<never> {
  throw new Error('Standalone collaboration server is disabled in Nimi single-user mode.')
}

export async function disconnect(): Promise<void> {
  // No-op: no standalone collaboration hub connection exists.
}

export async function invoke(_method: string, ..._args: unknown[]): Promise<never> {
  throw new Error('Standalone collaboration server is disabled in Nimi single-user mode.')
}

export function on(_event: string, _handler: (...args: unknown[]) => void): void {
  // No-op
}

export function off(_event: string, _handler: (...args: unknown[]) => void): void {
  // No-op
}
