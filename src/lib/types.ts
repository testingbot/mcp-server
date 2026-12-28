export type TestingBotConfig = {
  "testingbot-key": string;
  "testingbot-secret": string;
  // Hosted (HTTP) mode only: the caller's OAuth access token, forwarded
  // verbatim to the TestingBot API as `Authorization: Bearer`. When set, the
  // key/secret are empty and never used.
  "testingbot-bearer"?: string;
  // Hosted mode only: API base (default https://api.testingbot.com), so a
  // staging/dev resource server can point at a local Rails.
  "api-base"?: string;
  // Hosted mode only: tool descriptions and outputs name only the tools the
  // hosted server offers (startSession, not tb_openBrowser or startTunnel).
  hosted?: boolean;
};

export interface TestingBotOptions {
  api_key?: string;
  api_secret?: string;
  debug?: boolean;
}

export interface Browser {
  browserName: string;
  version?: string;
  platform?: string;
  os?: string;
}

export interface Device {
  id: string;
  name: string;
  platform: string;
  version: string;
  available: boolean;
}

export interface Test {
  session_id: string;
  status: string;
  browser: string;
  version: string;
  platform: string;
  duration: number;
  created_at: string;
  [key: string]: any;
}

export interface Build {
  id: number;
  name: string;
  tests: number;
  created_at: string;
  [key: string]: any;
}

// Shape of the TestingBot `GET /v1/user` response. Note the API does NOT return
// an `email` field, nor `minutes_used`/`minutes_limit`; available time is exposed
// as `seconds`. All fields are optional so a partial response degrades cleanly.
export interface UserInfo {
  first_name?: string;
  last_name?: string;
  email?: string;
  plan?: string;
  company?: string;
  country?: string;
  seconds?: number;
  max_concurrent?: number;
  max_concurrent_mobile?: number;
  [key: string]: any;
}

export interface Screenshot {
  id: string;
  url: string;
  screenshots: Array<{
    browser: string;
    version: string;
    os: string;
    image_url: string;
    thumb_url: string;
  }>;
  [key: string]: any;
}

// Shape of an entry returned by GET /v1/storage
export interface StorageFile {
  id: number;
  app_url: string;
  url?: string;
  filename: string;
  type?: string;
  version?: string;
  min_device_version?: string | null;
  sim_only?: boolean | null;
  state?: string;
  thumb?: string | null;
  created_at: string;
}

// What a tool handler gets besides its arguments. Both are optional to use:
// `progress` does nothing unless the client asked for progress on this call,
// and `signal` aborts when the client cancels the call or disconnects.
export interface ToolCallExtra {
  progress: (update: { progress: number; total?: number; message?: string }) => Promise<void>;
  signal: AbortSignal;
  // Present when the client supports the MCP Tasks extension. The tool
  // answers at once with a task the client polls, and `work` runs after the
  // call has returned; what `work` resolves to becomes the task's result.
  asTask?: (work: (task: TaskWork) => Promise<any>) => Promise<any>;
}

export interface TaskWork {
  // A short note the client sees while it polls.
  status: (message: string) => Promise<void>;
  // Aborts when the client cancels the task.
  signal: AbortSignal;
}
