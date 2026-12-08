// preload：安全桥，只暴露白名单 API
import { contextBridge } from 'electron'
import { IPC } from '../shared/types'
import { createSystemApi } from './api/system'
import { createConversationApi } from './api/conversation'
import { createChatApi } from './api/chat'
import { createKnowledgeApi } from './api/knowledge'
import { createMcpApi } from './api/mcp'
import { createAgentApi } from './api/agent'
import { createRuntimeApi } from './api/runtime'
import { createNotesFilesApi } from './api/notes-files'
import { createAuthorizationApi } from './api/authorization'
import { createBackupUpdateApi } from './api/backup-update'
import { createUiWindowApi } from './api/ui-window'

const api = {
  ...createSystemApi(IPC),
  ...createConversationApi(IPC),
  ...createChatApi(IPC),
  ...createKnowledgeApi(IPC),
  ...createMcpApi(IPC),
  ...createAgentApi(IPC),
  ...createRuntimeApi(IPC),
  ...createNotesFilesApi(IPC),
  ...createAuthorizationApi(IPC),
  ...createBackupUpdateApi(IPC),
  ...createUiWindowApi(IPC),
}

contextBridge.exposeInMainWorld('pocketai', api)

export type PocketAPI = typeof api
