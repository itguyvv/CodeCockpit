export type EngineId = 'claude' | 'codex' | 'opencode'

export interface EngineInfo {
  id: EngineId
  bin: string
  version: string
}

export interface AppInfo {
  claudeBin: string
  claudeVersion: string
  codexBin: string
  codexVersion: string
  opencodeBin: string
  opencodeVersion: string
  gitBash: string
  dataDir: string
  appRoot: string
  home: string
  appVersion: string
  lastCwd: string
  platform: 'darwin' | 'win32' | 'linux'
}

export interface NativeSessionInfo {
  sessionId: string
  cwd: string
  title: string
  permissionMode: string
  lastTs: number
  sizeBytes: number
  projectEncoded: string
  engine?: EngineId
  custom?: boolean
}

export interface RestoredSession {
  id: string
  claudeSessionId: string | null
  cwd: string
  mode: string
  title: string
  model?: string
  engine?: EngineId
  providerId?: string
}

/** One entry of the renderer workspace list pushed to main for the remote mirror */
export interface SyncedSession {
  id: string
  claudeSessionId: string | null
  cwd: string
  mode: string
  status: string
  title: string
  busy: boolean
  bgTasks: number
  model?: string
  engine: EngineId
}

/** Payload of pty:created — the renderer adopts remote/other-window creations through it */
export interface CreatedSession {
  id: string
  title: string
  cwd: string
  mode: string
  engine: EngineId
  claudeSessionId: string | null
  startedAt: number
}

export interface CodexUsage {
  primaryPercent: number
  primaryResetAt: number
  secondaryPercent: number
  secondaryResetAt: number
  plan: string
}

export interface SessionStatus {
  model: string
  tool: string | null
  toolDetail: string
  tokensIn: number
  tokensOut: number
  cacheRead: number
  cacheWrite: number
  costUsd: number
  turns: number
  toolCalls: number
  toolCounts: Record<string, number>
  durationMs: number
  lastActivity: number
  eventCount: number
  backgroundTasks: number
  codexUsage?: CodexUsage
}

export interface McpServerInfo {
  name: string
  type: string
  command: string
  args: string[]
}

export interface ProviderProfile {
  id: string
  name: string
  engine: EngineId
  baseUrl: string
  apiKey: string
  /** openCode only: provider id inside the generated config */
  providerId?: string
  /** openCode only: model id (-m providerId/modelId) */
  modelId?: string
  /** openCode only: AI SDK package implementing the provider protocol */
  npmPackage?: string
  /** claude only: model name mapping (all four may point at the same model) */
  modelMap?: { main?: string; haiku?: string; sonnet?: string; opus?: string }
  builtin?: boolean
}

export interface ProviderTestResult {
  ok: boolean
  ms: number
  error: string
}

export interface ProviderListResult {
  profiles: ProviderProfile[]
  activeByEngine: Partial<Record<EngineId, string>>
  configFiles: { claude: string; codex: string; opencode: string }
}

export type RuleScope = 'claude-global' | 'codex-global' | 'opencode-global' | 'project'

export interface RuleRef {
  scope: RuleScope
  engine?: EngineId
  cwd?: string
}

export interface RuleFile {
  path: string
  exists: boolean
  content: string
  crlf: boolean
}

export interface ProjectEntry {
  /** Normalized key (case-folded on Windows) */
  cwd: string
  /** Original spelling as last used */
  path: string
  addedAt: number
  lastUsedAt: number
  pinned: boolean
}

export interface AppSettings {
  lastCwd?: string
  defaultMode?: string
  defaultModel?: string
  locale?: string
  engines?: Partial<Record<EngineId, boolean>>
  confirmExit?: boolean
  /** xterm scrollback lines for new terminals */
  scrollback?: number
  /** Max history sessions shown in the sidebar panel (most recently active first) */
  maxHistory?: number
  /** Opt-in system notification when a session goes idle while the window is unfocused */
  notifyOnIdle?: boolean
  /** Opt-in: also surface the window and switch to the session when that notification fires */
  notifyOnFocusSession?: boolean
  /** Auto-check GitHub for a newer release once at startup; missing = on */
  checkUpdates?: boolean
  /** Built-in remote access WebSocket server; missing = off */
  remoteEnabled?: boolean
  /** Port the remote server listens on */
  remotePort?: number
}

export interface UpdateStatus {
  available: boolean
  version?: string
  url?: string
  /** Set when the check itself failed (offline / rate limit), so the UI can stay neutral */
  error?: string
}

export interface RemoteDevice {
  tokenHash: string
  name: string
  addedAt: number
  lastSeen: number
}

export interface RemoteState {
  enabled: boolean
  running: boolean
  port: number
  fp: string
  secret: string
  devices: RemoteDevice[]
  clientCount: number
}

export interface WorkbenchApi {
  getAppInfo: () => Promise<AppInfo>
  enginesDiscover: () => Promise<EngineInfo[]>
  createSession: (opts: {
    cwd?: string
    mode: string
    resumeId?: string
    title?: string
    model?: string
    cols?: number
    rows?: number
    engine?: EngineId
    providerId?: string
  }) => Promise<{ id: string }>
  pickDir: () => Promise<string>
  getSettings: () => Promise<AppSettings>
  setSettings: (patch: Partial<AppSettings>) => Promise<AppSettings>
  input: (id: string, data: string) => void
  resize: (id: string, cols: number, rows: number) => Promise<void>
  kill: (id: string) => Promise<void>
  setMode: (id: string, mode: string) => Promise<void>
  changeDir: (id: string, cwd: string) => Promise<void>
  getStatus: (id: string) => Promise<SessionStatus | null>
  listNativeSessions: (engine: EngineId) => Promise<NativeSessionInfo[]>
  renameSession: (claudeSessionId: string, title: string) => Promise<void>
  deleteSession: (claudeSessionId: string) => Promise<boolean>
  getTitles: () => Promise<Record<string, string>>
  loadWorkspace: () => Promise<RestoredSession[]>
  saveWorkspace: (list: RestoredSession[]) => Promise<boolean>
  workspaceSync: (list: SyncedSession[]) => void
  getHistoryOrder: () => Promise<{ groups?: string[]; items?: Record<string, string[]> }>
  saveHistoryOrder: (o: { groups: string[]; items: Record<string, string[]> }) => Promise<boolean>
  aliasesLoad: () => Promise<Record<string, string>>
  aliasesSet: (cwd: string, alias: string) => Promise<Record<string, string>>
  projectsLoad: () => Promise<ProjectEntry[]>
  projectsSetPinned: (cwd: string, pinned: boolean) => Promise<ProjectEntry[]>
  projectsHide: (encoded: string, hidden: boolean) => Promise<string[]>
  rulesPaths: () => Promise<{ claudeGlobal: string; codexGlobal: string; opencodeGlobal: string }>
  rulesRead: (ref: RuleRef) => Promise<RuleFile>
  rulesWrite: (ref: RuleRef, content: string, crlf: boolean) => Promise<string>
  providersList: () => Promise<ProviderListResult>
  providersSave: (profile: ProviderProfile) => Promise<ProviderListResult>
  providersTest: (profile: Partial<ProviderProfile> & Pick<ProviderProfile, 'engine' | 'baseUrl' | 'apiKey'>) => Promise<ProviderTestResult>
  providersDelete: (id: string) => Promise<ProviderListResult>
  providersSetActive: (engine: EngineId, id: string) => Promise<ProviderListResult>
  providersApplyGlobal: (engine: EngineId, id: string) => Promise<string>
  setDataDir: (custom: string) => Promise<string>
  mcpList: () => Promise<McpServerInfo[]>
  openPath: (p: string) => Promise<string>
  exportData: () => Promise<string>
  importData: () => Promise<string>
  copyText: (text: string) => void
  readText: () => Promise<string>
  clipboardHasImage: () => Promise<boolean>
  /** Clipboard image → { kind: 'image', path: saved temp PNG } or { kind: 'file', path: copied file } or null */
  saveClipboardImage: () => Promise<{ kind: 'image' | 'file'; path: string } | null>
  debugInfo: () => string
  onData: (cb: (id: string, data: string) => void) => () => void
  onExit: (cb: (id: string, exitCode: number) => void) => () => void
  onSessionId: (cb: (id: string, claudeSessionId: string) => void) => () => void
  onBusy: (cb: (id: string, busy: boolean, bg: number) => void) => () => void
  onStatus: (cb: (id: string, status: SessionStatus) => void) => () => void
  getCodexUsage: () => Promise<CodexUsage | null>
  onCodexUsage: (cb: (usage: CodexUsage) => void) => () => void
  onFocus: (cb: (id: string) => void) => () => void
  onCreated: (cb: (s: CreatedSession) => void) => () => void
  onUpdate: (cb: (version: string, url: string) => void) => () => void
  updateStatus: () => Promise<UpdateStatus>
  updateCheck: () => Promise<UpdateStatus>
  remoteGetState: () => Promise<RemoteState>
  remoteConsumePendingNotice: () => Promise<number | null>
  remoteSetEnabled: (on: boolean) => Promise<boolean>
  remoteSetPort: (port: number) => Promise<number>
  remoteRegenerateSecret: () => Promise<string>
  remoteListDevices: () => Promise<RemoteDevice[]>
  remoteRevokeDevice: (tokenHash: string) => Promise<boolean>
  remoteNetInfo: () => Promise<Array<{ address: string; iface: string; tailscale: boolean }>>
  remoteIpv6Info: () => Promise<Array<{ address: string; iface: string }>>
  onRemoteClients: (cb: (count: number) => void) => () => void
  onRemoteEvent: (cb: (e: { kind: string; name?: string }) => void) => () => void
}

declare global {
  interface Window {
    api: WorkbenchApi
  }
}

export {}
