import { api } from './api'
import { createAiGameImportJobApi } from './aiGameImportJobApi'

export type {
  AiGameImportAsset,
  AiGameImportJob,
  AiGameImportJobSummary,
  AiGameImportStatus,
  AiGameImportValidationReport,
} from './aiGameImportJobApi'

const service = createAiGameImportJobApi(api)

export const fetchAiGameImportJobs = service.list
export const fetchAiGameImportJob = service.get
