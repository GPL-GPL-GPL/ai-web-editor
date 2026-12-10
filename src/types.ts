// Shared contracts. All lanes import from here.

// ---------------------------------------------------------------------------
// Dev-server contracts
// ---------------------------------------------------------------------------

export interface DevServer {
  url: string;
  pid: number;
  kill: () => Promise<void>;
  // Subscribe to HMR/hot-update events parsed from the dev server's stdout.
  onHmrUpdate: (cb: () => void) => void;
}

export type ReadyDetector =
  | { kind: 'regex'; pattern: RegExp; timeoutMs?: number }
  | { kind: 'tcp'; timeoutMs?: number }
  | { kind: 'either'; pattern: RegExp; timeoutMs?: number };

export interface SpawnSpec {
  cmd: string;
  args: string[];
  env?: Record<string, string>;
  cwd: string;
  port: number;
  ready: ReadyDetector;
  hmrPattern?: RegExp | null;
}

// ---------------------------------------------------------------------------
// Project listing
// ---------------------------------------------------------------------------

export interface ProjectInfo {
  name: string;       // basename (display name)
  path: string;       // absolute path
  stack: string;      // 'vite' | 'next' | 'react-scripts' | 'node' | 'fastapi' | 'static' | 'unknown'
  launchable: boolean; // false → no detected stack
}

// ---------------------------------------------------------------------------
// History (edit records)
// ---------------------------------------------------------------------------

export interface EditRecord {
  id: string;
  ts: number;
  selector: string;
  change: string;
  filesTouched: string[];
  status: 'pending' | 'done' | 'error' | 'cancelled';
  durationMs?: number;
  errorMsg?: string;
}

// ---------------------------------------------------------------------------
// Picker
// ---------------------------------------------------------------------------

export interface PickerHoverPayload {
  rect: { x: number; y: number; width: number; height: number };
}
export interface PickerClickPayload {
  selector: string;
  tag: string;
  text: string;
  rect: { x: number; y: number; width: number; height: number };
  change: string;
  paneSide: 'main' | 'mirror';
}
export interface PickerReopenPayload {
  selector: string;
  change: string;
}

// ---------------------------------------------------------------------------
// Renderer ↔ main IPC channels
// ---------------------------------------------------------------------------

export const IPC = {
  app: {
    listProjects: 'app:list-projects',
    launchProject: 'app:launch-project',
    stopProject: 'app:stop-project',
    getState: 'app:get-state',
    cancelEdit: 'app:cancel-edit',
    warning: 'app:warning',
  },
  pickMode: {
    set: 'pick-mode:set',
    changed: 'pick-mode:changed',
  },
  history: {
    list: 'history:list',
    reopen: 'history:reopen',
    updated: 'history:updated',
  },
  setup: {
    progress: 'setup:progress',
  },
  devServer: {
    log: 'devserver:log',
  },
  agent: {
    event: 'agent:event',
    status: 'agent:status',
  },
  picker: {
    hover: 'picker:hover',
    click: 'picker:click',
    cancel: 'picker:cancel',
    setPickMode: 'picker:set-pick-mode',
    reopenWith: 'picker:reopen-with',
  },
} as const;

// ---------------------------------------------------------------------------
// Misc payloads
// ---------------------------------------------------------------------------

export interface SetupProgress {
  stage: 'detecting' | 'starting' | 'ready' | 'error' | 'stopped';
  message: string;
  percent?: number;
}

export interface AppWarning {
  message: string;
}

export interface DevServerLog {
  side: 'dev';
  line: string;
}

export interface AgentStatus {
  state: 'idle' | 'thinking' | 'searching' | 'editing' | 'done' | 'error' | 'cancelled';
  detail?: string;
  filesTouched?: string[];
  editId?: string;
  change?: string;
}

// ---------------------------------------------------------------------------
// Claude CLI stream-json shapes (loose; only consumed fields typed)
// ---------------------------------------------------------------------------

export interface AgentTextBlock { type: 'text'; text: string }
export interface AgentToolUseBlock {
  type: 'tool_use';
  name?: string;
  input?: { file_path?: string; pattern?: string; path?: string; [k: string]: unknown };
}
export interface AgentToolResultBlock { type: 'tool_result'; [k: string]: unknown }
export type AgentMessageContentBlock =
  | AgentTextBlock
  | AgentToolUseBlock
  | AgentToolResultBlock
  | { type: string; [k: string]: unknown };

export interface AgentSystemEvent { type: 'system'; [k: string]: unknown }
export interface AgentAssistantEvent {
  type: 'assistant';
  message?: { role?: string; content?: AgentMessageContentBlock[] };
}
export interface AgentResultEvent {
  type: 'result';
  subtype?: string;
  duration_ms?: number;
  [k: string]: unknown;
}
export type AgentEvent =
  | AgentSystemEvent
  | AgentAssistantEvent
  | AgentResultEvent
  | { type: string; [k: string]: unknown };

export interface AppState {
  projectPath: string | null;
  url: string | null;
  ready: boolean;
}
