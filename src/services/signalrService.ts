/**
 * Standalone .NET SignalR generation hub is excluded in Nimi delivery;
 * AI generation routes directly through Nimi Runtime (`scope.client.ai`).
 */
export const HubConnectionState = {
  Disconnected: 'Disconnected'
} as const

export function getHubUrl(): string {
  return ''
}

export function getConnectionState(): string {
  return HubConnectionState.Disconnected
}

export async function ensureConnection(): Promise<never> {
  throw new Error(
    'Standalone generation server is disabled in Nimi mode; use Nimi Runtime AI slots.'
  )
}

export async function disconnect(): Promise<void> {
  // No-op
}

export async function invoke(_method: string, ..._args: unknown[]): Promise<never> {
  throw new Error('Standalone generation server is disabled in Nimi mode.')
}

export function on(_event: string, _handler: (...args: unknown[]) => void): void {
  // No-op
}

export function off(_event: string, _handler: (...args: unknown[]) => void): void {
  // No-op
}
