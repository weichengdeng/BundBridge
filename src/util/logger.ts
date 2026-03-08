export type LogLevel = "debug" | "info" | "warn" | "error";

const levelOrder: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40
};

export interface Logger {
  level: LogLevel;
  debug(message: string, meta?: unknown): void;
  info(message: string, meta?: unknown): void;
  warn(message: string, meta?: unknown): void;
  error(message: string, meta?: unknown): void;
}

function normalizeLevel(input: string | undefined): LogLevel {
  const value = (input ?? "info").toLowerCase();
  if (value === "debug" || value === "info" || value === "warn" || value === "error") {
    return value;
  }
  return "info";
}

function toLine(level: LogLevel, message: string, meta?: unknown): string {
  const timestamp = new Date().toISOString();
  const payload = meta === undefined ? "" : ` ${JSON.stringify(meta)}`;
  return `[${timestamp}] ${level.toUpperCase()} ${message}${payload}\n`;
}

export function createStderrLogger(levelInput?: string): Logger {
  const level = normalizeLevel(levelInput);

  function write(levelName: LogLevel, message: string, meta?: unknown): void {
    if (levelOrder[levelName] < levelOrder[level]) {
      return;
    }
    process.stderr.write(toLine(levelName, message, meta));
  }

  return {
    level,
    debug: (message, meta) => write("debug", message, meta),
    info: (message, meta) => write("info", message, meta),
    warn: (message, meta) => write("warn", message, meta),
    error: (message, meta) => write("error", message, meta)
  };
}
