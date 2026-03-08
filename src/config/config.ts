import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";

export const DeviceConfigSchema = z.object({
  port: z.string().min(1),
  baudrate: z.number().int().positive().default(9600),
  bytesize: z.union([z.literal(5), z.literal(6), z.literal(7), z.literal(8)]).default(8),
  parity: z.union([z.literal("none"), z.literal("even"), z.literal("odd"), z.literal("mark"), z.literal("space")]).default("none"),
  stopbits: z.union([z.literal(1), z.literal(2)]).default(1),
  rtscts: z.boolean().default(false),
  dsrdtr: z.boolean().default(false),
  xonxoff: z.boolean().default(false),
  encoding: z.union([z.literal("utf8"), z.literal("ascii"), z.literal("latin1"), z.literal("hex"), z.literal("base64")]).default("utf8"),
  newline: z.string().default("\n"),
  read_mode: z.union([z.literal("line"), z.literal("bytes")]).default("line"),
  read_timeout_ms: z.number().int().positive().default(3000),
  max_buffer_bytes: z.number().int().positive().default(1024 * 1024)
});

export type DeviceConfig = z.infer<typeof DeviceConfigSchema>;

const ReconnectSchema = z.union([
  z.boolean(),
  z.object({
    enabled: z.boolean().default(true),
    max_attempts: z.number().int().positive().optional()
  })
]);

const BackoffSchema = z.object({
  initial_ms: z.number().int().positive().default(300),
  max_ms: z.number().int().positive().default(10_000),
  factor: z.number().positive().default(2)
});

export const AppConfigSchema = z.object({
  devices: z.record(z.string().min(1), DeviceConfigSchema).default({}),
  allowlist_ports: z.array(z.string().min(1)).optional(),
  default_device: z.string().min(1).optional(),
  reconnect: ReconnectSchema.optional(),
  backoff: BackoffSchema.optional()
});

export type AppConfig = z.infer<typeof AppConfigSchema>;

export interface ResolvedConfig {
  path: string;
  config: AppConfig;
}

export interface LoadConfigOptions {
  cliConfigPath?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

function defaultConfigPath(cwd: string): string {
  return path.join(cwd, "baudbridge.config.yaml");
}

export function resolveConfigPath(options: LoadConfigOptions = {}): string {
  const cwd = options.cwd ?? process.cwd();
  const envPath = options.env?.BAUDBRIDGE_CONFIG;
  const raw = options.cliConfigPath ?? envPath ?? defaultConfigPath(cwd);
  return path.resolve(cwd, raw);
}

export async function loadConfig(options: LoadConfigOptions = {}): Promise<ResolvedConfig> {
  const configPath = resolveConfigPath(options);
  const rawContent = await safeRead(configPath);
  const parsed = rawContent.length === 0 ? {} : parseByExt(configPath, rawContent);
  const config = AppConfigSchema.parse(parsed);
  return { path: configPath, config };
}

export async function saveConfig(configPath: string, config: AppConfig): Promise<void> {
  const parsed = AppConfigSchema.parse(config);
  const dirname = path.dirname(configPath);
  await mkdir(dirname, { recursive: true });
  const ext = path.extname(configPath).toLowerCase();

  if (ext === ".json") {
    await writeFile(configPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
    return;
  }

  await writeFile(configPath, YAML.stringify(parsed), "utf8");
}

async function safeRead(configPath: string): Promise<string> {
  try {
    return await readFile(configPath, "utf8");
  } catch (error) {
    const e = error as NodeJS.ErrnoException;
    if (e.code === "ENOENT") {
      return "";
    }
    throw error;
  }
}

function parseByExt(configPath: string, raw: string): unknown {
  const ext = path.extname(configPath).toLowerCase();
  if (ext === ".json") {
    return JSON.parse(raw);
  }
  return YAML.parse(raw);
}

export function normalizeReconnect(config: AppConfig): { enabled: boolean; maxAttempts?: number } {
  if (config.reconnect === undefined) {
    return { enabled: false };
  }
  if (typeof config.reconnect === "boolean") {
    return { enabled: config.reconnect };
  }
  return { enabled: config.reconnect.enabled, maxAttempts: config.reconnect.max_attempts };
}

export function normalizeBackoff(config: AppConfig): { initialMs: number; maxMs: number; factor: number } {
  const backoff = BackoffSchema.parse(config.backoff ?? {});
  return {
    initialMs: backoff.initial_ms,
    maxMs: backoff.max_ms,
    factor: backoff.factor
  };
}
