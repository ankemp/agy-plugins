export interface SseEvent {
  event: string;
  data: string;
}

export type ParsedSseBlock = SseEvent | { keepalive: true } | null;

export interface ReadSseStreamOptions {
  onEvent: (event: SseEvent) => void;
  onKeepalive?: () => void;
  signal?: AbortSignal | null;
}

export interface SseVisibilityTarget {
  addEventListener: (type: 'visibilitychange', listener: () => void) => void;
  removeEventListener?: (type: 'visibilitychange', listener: () => void) => void;
}

export interface SseReconnectLoopOptions {
  baseMs: number;
  maxMs: number;
  isHidden?: () => boolean;
  onConnect: () => void | Promise<void>;
  onPause?: () => void;
  onResume?: () => void;
  onScheduleReconnect?: (delayMs: number, attempt: number) => void;
  visibilityTarget?: SseVisibilityTarget | null;
}

export interface SseReconnectLoop {
  abort: () => void;
  clearTimer: () => void;
  beginAttempt: () => AbortController | null;
  isCurrent: (controller: AbortController | null) => boolean;
  finishAttempt: (controller: AbortController | null) => void;
  isActive: () => boolean;
  resetBackoff: () => void;
  scheduleReconnect: (delayOverride?: number | null) => boolean;
  pause: () => void;
  resume: () => void;
  syncVisibility: () => void;
  isPaused: () => boolean;
  start: () => void;
  dispose: () => void;
}

export function parseSseBlock(block: string): ParsedSseBlock;

export function readSseStream(response: Response, options: ReadSseStreamOptions): Promise<void>;

export function createSseReconnectLoop(options: SseReconnectLoopOptions): SseReconnectLoop;
