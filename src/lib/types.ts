export interface UsageWindow {
  key: string;
  label: string;
  used: number;
  resetsAt: string | null;
  /** Length of the window when it is not the standard 5-hour or weekly one (a monthly credit period). */
  lengthMs?: number;
  /** Cached reading whose reset time has passed: `used` describes the previous period. */
  expired?: boolean;
}

export interface ChatSession {
  id: string;
  name: string | null;
  folder: string | null;
  lastActiveAt: number;
  working: boolean;
  state?: 'busy' | 'waiting' | 'paused';
  pauseUntil?: number;
}

export type AccountStatus = 'ok' | 'no_login' | 'expired' | 'no_seat' | 'error';

export interface Account {
  id: string;
  name: string;
  configDir: string;
  /** Absent for Claude Code accounts. */
  provider?: 'codex' | 'grok' | 'cursor' | 'opencode';
  fetchedAt: number;
  plan?: string | null;
  seatTier?: 'standard' | 'premium' | null;
  /** Snapshot seeded without a known plan: limits shown may be incomplete. */
  planUnknown?: boolean;
  status: AccountStatus;
  authStatus?: AccountStatus;
  /** When the server asks again after the service refused because of too many requests. */
  retryAt?: number;
  nextPollAt?: number | null;
  message?: string;
  windows?: UsageWindow[];
  sessions?: ChatSession[];
  /** Its Claude Desktop. `waiting`: changes from other accounts the open window does not show yet; `working`: chats running in it; `signIn`: its sign-in is too old for new chats. */
  desktop?: { waiting: number; working: number; canRestart: boolean; signIn: boolean };
  stale?: boolean;
  staleMessage?: string;
}

export interface UsageResponse {
  serverTime: number;
  mock: boolean;
  accounts: Account[];
}

export type Point = [number, number];
export type RangeKey = '6h' | '24h' | '7d';
export type Level = 'good' | 'warn' | 'bad';

export interface NamedShare { name: string; tokens: number; cost: number; requests?: number; input?: number; output?: number; cacheRead?: number; cacheWrite?: number }
export interface DayUsage {
  date: string;
  requests: number;
  failed: number;
  canceled: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  cost: number;
  unpriced: number;
  reasoning?: number;
  models: NamedShare[];
  projects: NamedShare[];
  /** Per-client slice of this day (Claude Code, Codex, OpenCode...); the day itself is their sum. */
  clients?: Record<string, Omit<DayUsage, 'date' | 'clients'>>;
}
export interface ModelPrice { input: number; output: number; cacheRead: number; cacheWrite: number }
export interface TokenReport {
  scanning: boolean;
  ready: boolean;
  done: number;
  total: number;
  updatedAt: number;
  days: DayUsage[];
  /** USD per million tokens for models with a known public price; others are absent. */
  prices?: Record<string, ModelPrice>;
  /** Optional: the server's current calendar day (YYYY-MM-DD) and zone, when it reports them. */
  today?: string;
  timeZone?: string;
}
