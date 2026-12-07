import { api } from './api'
import { createAiGameImportTokenApi } from './aiGameImportTokenApi'

const service = createAiGameImportTokenApi(api)

export const fetchAiGameImportTokens = service.list
export const createAiGameImportToken = service.create
export const revokeAiGameImportToken = service.revoke
