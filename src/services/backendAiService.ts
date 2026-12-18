import { disconnect as signalrDisconnect } from './signalrService'

interface BackendStreamOptions {
  provider: string
  signal?: AbortSignal
}

const BACKEND_DISABLED_ERROR =
  'Standalone backend SignalR AI hub is disabled in Nimi carrier builds. Use Nimi Runtime model slots instead.'

export async function backendStream(
  _prompt: string,
  _systemPrompt: string,
  _model: string,
  _onChunk?: (text: string, accumulated: string) => void,
  _options: BackendStreamOptions = {} as BackendStreamOptions
): Promise<string> {
  throw new Error(BACKEND_DISABLED_ERROR)
}

export async function backendTestConnection(
  _provider: string,
  _model: string
): Promise<{ success: boolean; model: string | null; error: string | null }> {
  return {
    success: false,
    model: null,
    error: BACKEND_DISABLED_ERROR
  }
}

export async function backendListModels(_provider: string): Promise<{
  success: boolean
  models: Array<{ id: string; name: string }>
  error: string | null
}> {
  return {
    success: false,
    models: [],
    error: BACKEND_DISABLED_ERROR
  }
}

export { signalrDisconnect as disconnectBackend }
