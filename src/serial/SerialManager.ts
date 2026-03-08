import { EventEmitter } from "node:events";
import { SerialPort } from "serialport";
import { ReadlineParser } from "@serialport/parser-readline";
import type { AppConfig, DeviceConfig } from "../config/config.js";
import { DeviceConfigSchema, normalizeBackoff, normalizeReconnect } from "../config/config.js";
import type { Logger } from "../util/logger.js";
import { AsyncMutex } from "../util/mutex.js";
import { ByteRingBuffer } from "../util/ringBuffer.js";
import { errResult, okResult, type BridgeResult } from "../util/result.js";

export type ReadMode = "line" | "bytes";

export interface RequestExpect {
  type: "delimiter" | "regex";
  delimiter?: string;
  regex?: string;
  flags?: string;
}

export interface AliasStatusData {
  alias: string;
  open: boolean;
  port?: string;
  config?: DeviceConfig;
  stats: {
    received_bytes: number;
    sent_bytes: number;
    dropped_bytes: number;
    pending_bytes: number;
    ring_bytes: number;
    reconnect_attempts: number;
  };
  last_error?: string;
}

export interface DeviceSummary {
  alias: string;
  configured: boolean;
  open: boolean;
  port?: string;
  baudrate?: number;
}

export interface SerialPortInfo {
  path: string;
  manufacturer?: string;
  serialNumber?: string;
  pnpId?: string;
  locationId?: string;
  productId?: string;
  vendorId?: string;
}

type SerialPortLike = EventEmitter & {
  isOpen: boolean;
  path: string;
  open(callback?: (error: Error | null | undefined) => void): void;
  close(callback?: (error: Error | null | undefined) => void): void;
  write(chunk: Buffer, callback?: (error: Error | null | undefined) => void): boolean;
  drain(callback?: (error: Error | null | undefined) => void): void;
  flush(callback?: (error: Error | null | undefined) => void): void;
  pipe?<T extends NodeJS.WritableStream>(destination: T): T;
  set?(options: { dtr?: boolean; rts?: boolean }, callback?: (error: Error | null | undefined) => void): void;
};

type SerialPortCtor = {
  new (options: Record<string, unknown>): SerialPortLike;
  list: () => Promise<SerialPortInfo[]>;
};

type ReadlineParserCtor = new (options?: { delimiter?: string; includeDelimiter?: boolean; encoding?: BufferEncoding }) => EventEmitter;

interface AliasState {
  alias: string;
  mutex: AsyncMutex;
  port?: SerialPortLike;
  parser?: EventEmitter;
  config?: DeviceConfig;
  intentionalClose: boolean;
  reconnectTimer?: NodeJS.Timeout;
  reconnectAttempts: number;
  tail: ByteRingBuffer;
  pendingChunks: Buffer[];
  pendingBytes: number;
  lineQueue: string[];
  lineQueueBytes: number;
  waiters: Set<() => void>;
  receivedBytes: number;
  sentBytes: number;
  droppedBytes: number;
  lastError?: string;
}

const DEFAULT_BUFFER_BYTES = 1024 * 1024;

export class SerialManager {
  private readonly states = new Map<string, AliasState>();

  constructor(
    private readonly getConfig: () => AppConfig,
    private readonly logger: Logger,
    private readonly deps: {
      SerialPortClass?: SerialPortCtor;
      ReadlineParserClass?: ReadlineParserCtor;
    } = {}
  ) {}

  async listPorts(): Promise<BridgeResult<{ ports: SerialPortInfo[] }>> {
    try {
      const SerialCtor = this.deps.SerialPortClass ?? (SerialPort as unknown as SerialPortCtor);
      const ports = await SerialCtor.list();
      return okResult({ ports }, `Found ${ports.length} serial ports.`);
    } catch (error) {
      return errResult("LIST_PORTS_FAILED", "Failed to enumerate serial ports.", toHints(error), { ports: [] }, "Unable to list ports.");
    }
  }

  async listDevices(): Promise<BridgeResult<{ devices: DeviceSummary[]; default_device?: string }>> {
    const config = this.getConfig();
    const aliases = new Set<string>([...Object.keys(config.devices), ...this.states.keys()]);
    const devices: DeviceSummary[] = [];

    for (const alias of aliases) {
      const state = this.getOrCreateState(alias);
      const cfg = config.devices[alias];
      devices.push({
        alias,
        configured: Boolean(cfg),
        open: Boolean(state.port?.isOpen),
        port: state.config?.port ?? cfg?.port,
        baudrate: state.config?.baudrate ?? cfg?.baudrate
      });
    }

    devices.sort((a, b) => a.alias.localeCompare(b.alias));
    return okResult({ devices, default_device: config.default_device }, `Found ${devices.length} devices.`);
  }

  async open(alias: string, overrides?: Partial<DeviceConfig>, force = false): Promise<BridgeResult<{ alias: string; status: AliasStatusData }>> {
    const state = this.getOrCreateState(alias);
    return state.mutex.runExclusive(async () => this.openUnlocked(state, overrides, force));
  }

  async close(alias: string): Promise<BridgeResult<{ alias: string; status: AliasStatusData }>> {
    const state = this.getOrCreateState(alias);
    return state.mutex.runExclusive(async () => {
      const result = await this.closeUnlocked(state);
      return result;
    });
  }

  async write(
    alias: string,
    data: string,
    encoding?: BufferEncoding,
    appendNewline = false,
    asHex = false
  ): Promise<BridgeResult<{ alias: string; bytes_written: number }>> {
    const state = this.getOrCreateState(alias);
    return state.mutex.runExclusive(async () => {
      if (!state.port?.isOpen || !state.config) {
        return errResult("NOT_OPEN", `Device ${alias} is not open.`, ["Call open(alias) first."], { alias, bytes_written: 0 }, `Device ${alias} is closed.`);
      }

      const payload = this.buildWritePayload(data, state.config, encoding, appendNewline, asHex);
      if (!payload.ok) {
        return errResult(
          payload.error?.code ?? "WRITE_PAYLOAD_ERROR",
          payload.error?.message ?? "Failed to encode payload.",
          payload.error?.hints ?? [],
          { alias, bytes_written: 0 },
          payload.text
        );
      }

      await writePort(state.port, payload.data.buffer);
      await drainPort(state.port);
      state.sentBytes += payload.data.buffer.length;

      return okResult(
        { alias, bytes_written: payload.data.buffer.length },
        `Wrote ${payload.data.buffer.length} bytes to ${alias}.`
      );
    });
  }

  async read(
    alias: string,
    mode?: ReadMode,
    timeoutMs?: number,
    maxBytes?: number,
    delimiter?: string
  ): Promise<BridgeResult<{ alias: string; mode: ReadMode; bytes: number; data: string; encoding: BufferEncoding; timed_out: boolean }>> {
    const state = this.getOrCreateState(alias);
    return state.mutex.runExclusive(async () => {
      if (!state.config) {
        return errResult(
          "NOT_CONFIGURED",
          `No configuration found for alias ${alias}.`,
          ["Add the alias in config.devices or pass overrides in open()."],
          { alias, mode: mode ?? "bytes", bytes: 0, data: "", encoding: "utf8", timed_out: false },
          `Alias ${alias} is not configured.`
        );
      }

      const selectedMode = mode ?? state.config.read_mode;
      const selectedEncoding = normalizeEncoding(state.config.encoding);
      const waitMs = timeoutMs ?? state.config.read_timeout_ms;
      const targetDelimiter = delimiter ?? state.config.newline;

      const deadline = Date.now() + waitMs;
      while (Date.now() <= deadline) {
        if (selectedMode === "line") {
          const lineResult = this.consumeLine(state, targetDelimiter, selectedEncoding);
          if (lineResult) {
            return okResult(
              {
                alias,
                mode: "line",
                bytes: Buffer.byteLength(lineResult, selectedEncoding),
                data: lineResult,
                encoding: selectedEncoding,
                timed_out: false
              },
              `Read one line from ${alias}.`
            );
          }
        } else {
          const bytesToRead = Math.max(1, maxBytes ?? 4096);
          const buffer = this.consumePendingBytes(state, bytesToRead);
          if (buffer.length > 0) {
            return okResult(
              {
                alias,
                mode: "bytes",
                bytes: buffer.length,
                data: buffer.toString(selectedEncoding),
                encoding: selectedEncoding,
                timed_out: false
              },
              `Read ${buffer.length} bytes from ${alias}.`
            );
          }
        }

        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          break;
        }
        const gotSignal = await this.waitForData(state, remaining);
        if (!gotSignal) {
          break;
        }
      }

      return errResult(
        "READ_TIMEOUT",
        `No data available for ${alias} within ${waitMs} ms.`,
        ["Increase timeout_ms.", "Verify the device is sending data."],
        {
          alias,
          mode: selectedMode,
          bytes: 0,
          data: "",
          encoding: selectedEncoding,
          timed_out: true
        },
        `Read timed out for ${alias}.`
      );
    });
  }

  async request(
    alias: string,
    requestData: string,
    expect: RequestExpect,
    timeoutMs?: number,
    appendNewline = true
  ): Promise<BridgeResult<{ alias: string; response: string; bytes: number; encoding: BufferEncoding; timed_out: boolean }>> {
    const state = this.getOrCreateState(alias);

    return state.mutex.runExclusive(async () => {
      if (!state.port?.isOpen || !state.config) {
        return errResult(
          "NOT_OPEN",
          `Device ${alias} is not open.`,
          ["Call open(alias) first."],
          { alias, response: "", bytes: 0, encoding: "utf8", timed_out: false },
          `Device ${alias} is closed.`
        );
      }

      const encoding = normalizeEncoding(state.config.encoding);
      const timeout = timeoutMs ?? state.config.read_timeout_ms;

      const payload = this.buildWritePayload(requestData, state.config, encoding, appendNewline, false);
      if (!payload.ok) {
        return errResult(
          payload.error?.code ?? "WRITE_PAYLOAD_ERROR",
          payload.error?.message ?? "Failed to encode payload.",
          payload.error?.hints ?? [],
          { alias, response: "", bytes: 0, encoding, timed_out: false },
          payload.text
        );
      }

      await writePort(state.port, payload.data.buffer);
      await drainPort(state.port);
      state.sentBytes += payload.data.buffer.length;

      let accumulated = "";
      const deadline = Date.now() + timeout;
      while (Date.now() <= deadline) {
        const chunk = this.consumePendingBytes(state, 64 * 1024);
        if (chunk.length > 0) {
          accumulated += chunk.toString(encoding);
          const matched = matchExpected(accumulated, expect);
          if (matched.matched) {
            return okResult(
              {
                alias,
                response: matched.response,
                bytes: Buffer.byteLength(matched.response, encoding),
                encoding,
                timed_out: false
              },
              `Request matched expectation on ${alias}.`
            );
          }
        }

        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          break;
        }
        const signaled = await this.waitForData(state, remaining);
        if (!signaled) {
          break;
        }
      }

      return errResult(
        "REQUEST_TIMEOUT",
        `Timed out waiting for expected response on ${alias}.`,
        ["Increase timeout_ms.", "Check expect.delimiter or expect.regex.", "Verify device response format."],
        { alias, response: accumulated, bytes: Buffer.byteLength(accumulated, encoding), encoding, timed_out: true },
        `Request timeout on ${alias}.`
      );
    });
  }

  async status(alias: string): Promise<BridgeResult<{ status: AliasStatusData }>> {
    const state = this.getOrCreateState(alias);
    return okResult({ status: this.buildStatus(state) }, `Status for ${alias}.`);
  }

  async flush(alias: string, direction: "in" | "out" | "both"): Promise<BridgeResult<{ alias: string; direction: "in" | "out" | "both" }>> {
    const state = this.getOrCreateState(alias);

    return state.mutex.runExclusive(async () => {
      if (!state.port?.isOpen) {
        return errResult("NOT_OPEN", `Device ${alias} is not open.`, ["Call open(alias) first."], { alias, direction }, `Device ${alias} is closed.`);
      }

      if (direction === "in" || direction === "both") {
        await flushPort(state.port);
      }
      if (direction === "out" || direction === "both") {
        await drainPort(state.port);
      }

      return okResult({ alias, direction }, `Flushed ${direction} buffers for ${alias}.`);
    });
  }

  async tail(alias: string, maxBytes = 4096, encoding: BufferEncoding = "utf8"): Promise<BridgeResult<{ alias: string; bytes: number; base64: string; text: string; encoding: BufferEncoding }>> {
    const state = this.getOrCreateState(alias);
    const tailBuffer = state.tail.readTail(maxBytes);
    return okResult(
      {
        alias,
        bytes: tailBuffer.length,
        base64: tailBuffer.toString("base64"),
        text: tailBuffer.toString(encoding),
        encoding
      },
      `Fetched ${tailBuffer.length} tail bytes for ${alias}.`
    );
  }

  async shutdown(): Promise<void> {
    const closeTasks: Promise<unknown>[] = [];
    for (const state of this.states.values()) {
      closeTasks.push(state.mutex.runExclusive(async () => {
        await this.closeUnlocked(state);
      }));
    }
    await Promise.all(closeTasks);
  }

  private async openUnlocked(state: AliasState, overrides?: Partial<DeviceConfig>, force = false): Promise<BridgeResult<{ alias: string; status: AliasStatusData }>> {
    const alias = state.alias;
    const configOrError = this.resolveAliasConfig(alias, overrides);
    if (!configOrError.ok) {
      return errResult(
        configOrError.error?.code ?? "CONFIG_INVALID",
        configOrError.error?.message ?? `Invalid configuration for ${alias}.`,
        configOrError.error?.hints ?? [],
        { alias, status: this.buildStatus(state) },
        configOrError.text
      );
    }

    const config = configOrError.data.config;
    if (state.port?.isOpen) {
      if (!force) {
        return errResult(
          "ALREADY_OPEN",
          `Device ${alias} is already open.`,
          ["Use force=true to reopen with updated options."],
          { alias, status: this.buildStatus(state) },
          `Device ${alias} is already open.`
        );
      }
      await this.closeUnlocked(state);
    }

    const SerialCtor = this.deps.SerialPortClass ?? (SerialPort as unknown as SerialPortCtor);
    const ReadlineCtor = this.deps.ReadlineParserClass ?? (ReadlineParser as unknown as ReadlineParserCtor);

    const portOptions = {
      path: config.port,
      baudRate: config.baudrate,
      dataBits: config.bytesize,
      stopBits: config.stopbits,
      parity: config.parity,
      rtscts: config.rtscts,
      xon: config.xonxoff,
      xoff: config.xonxoff,
      autoOpen: false
    } as const;

    const port = new SerialCtor(portOptions as unknown as Record<string, unknown>);

    state.intentionalClose = false;
    state.config = config;
    state.tail = new ByteRingBuffer(config.max_buffer_bytes || DEFAULT_BUFFER_BYTES);
    state.lineQueue = [];
    state.lineQueueBytes = 0;
    state.pendingChunks = [];
    state.pendingBytes = 0;

    port.on("data", (chunk: Buffer) => this.handleData(state, Buffer.from(chunk)));
    port.on("error", (error: Error) => {
      state.lastError = error.message;
      this.logger.error(`Serial error on ${alias}`, { error: error.message });
      this.notifyWaiters(state);
    });
    port.on("close", () => {
      this.handleClosed(state);
    });

    try {
      await openPort(port);

      if (config.dsrdtr && port.set) {
        await setPort(port, { dtr: true, rts: true });
      }

      const parser = port.pipe?.(
        new ReadlineCtor({ delimiter: config.newline, includeDelimiter: true, encoding: normalizeEncoding(config.encoding) }) as unknown as NodeJS.WritableStream
      ) as EventEmitter | undefined;
      if (parser) {
        state.parser = parser;
        parser.on("data", (line: string) => {
          this.pushLine(state, line);
        });
      }

      state.port = port;
      state.reconnectAttempts = 0;
      state.lastError = undefined;
      clearReconnectTimer(state);

      return okResult(
        { alias, status: this.buildStatus(state) },
        `Opened ${alias} (${config.port} @ ${config.baudrate}).`
      );
    } catch (error) {
      state.lastError = error instanceof Error ? error.message : String(error);
      state.port = undefined;
      const hints = toHints(error);
      return errResult(
        "OPEN_FAILED",
        `Failed to open ${alias}.`,
        hints,
        { alias, status: this.buildStatus(state) },
        `Failed to open ${alias}.`
      );
    }
  }

  private async closeUnlocked(state: AliasState): Promise<BridgeResult<{ alias: string; status: AliasStatusData }>> {
    const alias = state.alias;
    clearReconnectTimer(state);

    if (!state.port) {
      return okResult({ alias, status: this.buildStatus(state) }, `Device ${alias} is already closed.`);
    }

    const port = state.port;
    state.intentionalClose = true;

    try {
      if (port.isOpen) {
        await closePort(port);
      }
    } catch (error) {
      state.lastError = error instanceof Error ? error.message : String(error);
      return errResult(
        "CLOSE_FAILED",
        `Failed to close ${alias}.`,
        toHints(error),
        { alias, status: this.buildStatus(state) },
        `Failed to close ${alias}.`
      );
    }

    this.detachPort(state);
    this.notifyWaiters(state);

    return okResult({ alias, status: this.buildStatus(state) }, `Closed ${alias}.`);
  }

  private resolveAliasConfig(alias: string, overrides?: Partial<DeviceConfig>): BridgeResult<{ config: DeviceConfig }> {
    const config = this.getConfig();
    const fromFile = config.devices[alias];

    if (!fromFile && !overrides?.port) {
      return errResult(
        "UNKNOWN_ALIAS",
        `Alias ${alias} is not configured.`,
        ["Add config.devices.<alias> in config file.", "Or provide overrides.port in open()."],
        { config: undefined as unknown as DeviceConfig },
        `Alias ${alias} is missing in config.`
      );
    }

    try {
      const merged = DeviceConfigSchema.parse({ ...fromFile, ...overrides });
      if (config.allowlist_ports && !config.allowlist_ports.includes(merged.port)) {
        return errResult(
          "PORT_NOT_ALLOWED",
          `Port ${merged.port} is not in allowlist_ports.`,
          ["Update allowlist_ports in config.", "Use an allowed port."],
          { config: merged },
          `Port ${merged.port} is not allowed.`
        );
      }
      return okResult({ config: merged }, `Resolved config for ${alias}.`);
    } catch (error) {
      return errResult(
        "CONFIG_INVALID",
        `Invalid configuration for ${alias}.`,
        ["Check baudrate, bytesize, parity and stopbits."],
        { config: undefined as unknown as DeviceConfig },
        `Invalid configuration for ${alias}.`
      );
    }
  }

  private handleData(state: AliasState, chunk: Buffer): void {
    if (!state.config) {
      return;
    }

    state.receivedBytes += chunk.length;
    const droppedTail = state.tail.push(chunk);
    state.droppedBytes += droppedTail;

    this.pushPending(state, chunk, state.config.max_buffer_bytes || DEFAULT_BUFFER_BYTES);
    this.notifyWaiters(state);
  }

  private pushPending(state: AliasState, chunk: Buffer, maxBytes: number): void {
    if (chunk.length === 0) {
      return;
    }

    state.pendingChunks.push(chunk);
    state.pendingBytes += chunk.length;

    while (state.pendingBytes > maxBytes && state.pendingChunks.length > 0) {
      const overflow = state.pendingBytes - maxBytes;
      const first = state.pendingChunks[0];
      if (first.length <= overflow) {
        state.pendingChunks.shift();
        state.pendingBytes -= first.length;
        state.droppedBytes += first.length;
      } else {
        state.pendingChunks[0] = first.subarray(overflow);
        state.pendingBytes -= overflow;
        state.droppedBytes += overflow;
      }
    }
  }

  private consumePendingBytes(state: AliasState, maxBytes: number): Buffer {
    let remain = Math.min(maxBytes, state.pendingBytes);
    if (remain <= 0) {
      return Buffer.alloc(0);
    }

    const out: Buffer[] = [];
    while (remain > 0 && state.pendingChunks.length > 0) {
      const first = state.pendingChunks[0];
      if (first.length <= remain) {
        out.push(first);
        state.pendingChunks.shift();
        state.pendingBytes -= first.length;
        remain -= first.length;
      } else {
        out.push(first.subarray(0, remain));
        state.pendingChunks[0] = first.subarray(remain);
        state.pendingBytes -= remain;
        remain = 0;
      }
    }

    return Buffer.concat(out);
  }

  private consumeLine(state: AliasState, delimiter: string, encoding: BufferEncoding): string | undefined {
    if (delimiter === state.config?.newline && state.lineQueue.length > 0) {
      const line = state.lineQueue.shift();
      if (line) {
        state.lineQueueBytes -= Buffer.byteLength(line, encoding);
        return line;
      }
    }

    if (state.pendingBytes === 0) {
      return undefined;
    }

    const merged = Buffer.concat(state.pendingChunks);
    const asText = merged.toString(encoding);
    const idx = asText.indexOf(delimiter);
    if (idx < 0) {
      return undefined;
    }

    const consumedText = asText.slice(0, idx + delimiter.length);
    const consumedBytes = Buffer.byteLength(consumedText, encoding);
    this.consumePendingBytes(state, consumedBytes);
    return consumedText;
  }

  private pushLine(state: AliasState, line: string): void {
    const encoding = normalizeEncoding(state.config?.encoding ?? "utf8");
    state.lineQueue.push(line);
    state.lineQueueBytes += Buffer.byteLength(line, encoding);

    const max = state.config?.max_buffer_bytes ?? DEFAULT_BUFFER_BYTES;
    while (state.lineQueueBytes > max && state.lineQueue.length > 0) {
      const removed = state.lineQueue.shift() as string;
      state.lineQueueBytes -= Buffer.byteLength(removed, encoding);
      state.droppedBytes += Buffer.byteLength(removed, encoding);
    }

    this.notifyWaiters(state);
  }

  private async waitForData(state: AliasState, timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        state.waiters.delete(onSignal);
        resolve(false);
      }, Math.max(1, timeoutMs));

      const onSignal = () => {
        clearTimeout(timer);
        resolve(true);
      };

      state.waiters.add(onSignal);
    });
  }

  private notifyWaiters(state: AliasState): void {
    if (state.waiters.size === 0) {
      return;
    }
    const list = Array.from(state.waiters);
    state.waiters.clear();
    for (const wake of list) {
      wake();
    }
  }

  private handleClosed(state: AliasState): void {
    this.detachPort(state);
    this.notifyWaiters(state);

    if (state.intentionalClose) {
      state.intentionalClose = false;
      return;
    }

    const globalConfig = this.getConfig();
    const reconnect = normalizeReconnect(globalConfig);
    if (!reconnect.enabled) {
      return;
    }

    if (reconnect.maxAttempts !== undefined && state.reconnectAttempts >= reconnect.maxAttempts) {
      this.logger.warn(`Reconnect attempts reached max for ${state.alias}`);
      return;
    }

    const backoff = normalizeBackoff(globalConfig);
    const delay = Math.min(backoff.maxMs, Math.floor(backoff.initialMs * Math.pow(backoff.factor, state.reconnectAttempts)));
    state.reconnectAttempts += 1;
    clearReconnectTimer(state);
    state.reconnectTimer = setTimeout(async () => {
      const result = await this.open(state.alias, undefined, true);
      if (!result.ok) {
        this.logger.warn(`Reconnect failed for ${state.alias}`, { error: result.error?.message });
        this.handleClosed(state);
      }
    }, delay);

    this.logger.warn(`Scheduling reconnect for ${state.alias} in ${delay}ms`);
  }

  private detachPort(state: AliasState): void {
    if (state.parser) {
      state.parser.removeAllListeners();
      state.parser = undefined;
    }

    if (state.port) {
      state.port.removeAllListeners();
      state.port = undefined;
    }
  }

  private buildStatus(state: AliasState): AliasStatusData {
    return {
      alias: state.alias,
      open: Boolean(state.port?.isOpen),
      port: state.config?.port,
      config: state.config,
      stats: {
        received_bytes: state.receivedBytes,
        sent_bytes: state.sentBytes,
        dropped_bytes: state.droppedBytes,
        pending_bytes: state.pendingBytes,
        ring_bytes: state.tail.size,
        reconnect_attempts: state.reconnectAttempts
      },
      last_error: state.lastError
    };
  }

  private buildWritePayload(
    data: string,
    config: DeviceConfig,
    encoding: BufferEncoding | undefined,
    appendNewline: boolean,
    asHex: boolean
  ): BridgeResult<{ buffer: Buffer }> {
    try {
      let buffer: Buffer;
      if (asHex) {
        const normalized = data.replace(/[^a-fA-F0-9]/g, "");
        if (normalized.length % 2 !== 0) {
          return errResult("BAD_HEX", "Hex data length must be even.", ["Use two hex chars per byte."], { buffer: Buffer.alloc(0) }, "Invalid hex payload.");
        }
        buffer = Buffer.from(normalized, "hex");
      } else {
        const selectedEncoding = encoding ?? normalizeEncoding(config.encoding);
        buffer = Buffer.from(data, selectedEncoding);
      }

      if (appendNewline) {
        buffer = Buffer.concat([buffer, Buffer.from(config.newline, normalizeEncoding(config.encoding))]);
      }

      return okResult({ buffer }, `Prepared ${buffer.length} bytes.`);
    } catch (error) {
      return errResult("WRITE_PAYLOAD_ERROR", "Failed to build write payload.", toHints(error), { buffer: Buffer.alloc(0) }, "Failed to encode payload.");
    }
  }

  private getOrCreateState(alias: string): AliasState {
    let state = this.states.get(alias);
    if (state) {
      return state;
    }

    state = {
      alias,
      mutex: new AsyncMutex(),
      intentionalClose: false,
      reconnectAttempts: 0,
      tail: new ByteRingBuffer(DEFAULT_BUFFER_BYTES),
      pendingChunks: [],
      pendingBytes: 0,
      lineQueue: [],
      lineQueueBytes: 0,
      waiters: new Set(),
      receivedBytes: 0,
      sentBytes: 0,
      droppedBytes: 0
    };

    this.states.set(alias, state);
    return state;
  }
}

function normalizeEncoding(encoding: string): BufferEncoding {
  if (encoding === "hex" || encoding === "base64" || encoding === "ascii" || encoding === "latin1" || encoding === "utf8") {
    return encoding;
  }
  return "utf8";
}

function clearReconnectTimer(state: AliasState): void {
  if (state.reconnectTimer) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = undefined;
  }
}

function matchExpected(input: string, expect: RequestExpect): { matched: boolean; response: string } {
  if (expect.type === "delimiter") {
    const delimiter = expect.delimiter ?? "\n";
    const idx = input.indexOf(delimiter);
    if (idx < 0) {
      return { matched: false, response: "" };
    }
    return { matched: true, response: input.slice(0, idx + delimiter.length) };
  }

  if (!expect.regex) {
    return { matched: false, response: "" };
  }

  try {
    const regex = new RegExp(expect.regex, expect.flags ?? "");
    const match = input.match(regex);
    if (!match) {
      return { matched: false, response: "" };
    }
    return { matched: true, response: match[0] };
  } catch {
    return { matched: false, response: "" };
  }
}

function toHints(error: unknown): string[] {
  const message = error instanceof Error ? error.message : String(error);
  const hints: string[] = [];

  if (message.includes("EACCES") || message.includes("permission")) {
    hints.push("Check serial device permissions (Linux: dialout/uucp group).", "Try running with sufficient privileges.");
  }
  if (message.includes("ENOENT") || message.includes("not found")) {
    hints.push("Verify the serial port path exists.", "Run list_ports() to inspect available ports.");
  }
  if (message.includes("EBUSY") || message.includes("in use")) {
    hints.push("Another process may already own the port.", "Close competing serial monitors/tools.");
  }
  if (hints.length === 0) {
    hints.push("Inspect logs for stack trace and OS error details.");
  }

  return hints;
}

function openPort(port: SerialPortLike): Promise<void> {
  return new Promise((resolve, reject) => {
    port.open((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

function closePort(port: SerialPortLike): Promise<void> {
  return new Promise((resolve, reject) => {
    port.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

function writePort(port: SerialPortLike, data: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    port.write(data, (error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

function flushPort(port: SerialPortLike): Promise<void> {
  return new Promise((resolve, reject) => {
    port.flush((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

function drainPort(port: SerialPortLike): Promise<void> {
  return new Promise((resolve, reject) => {
    port.drain((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

function setPort(port: SerialPortLike, options: { dtr?: boolean; rts?: boolean }): Promise<void> {
  if (!port.set) {
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    port.set?.(options, (error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}
