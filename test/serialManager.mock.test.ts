import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import type { AppConfig } from "../src/config/config.js";
import { SerialManager } from "../src/serial/SerialManager.js";
import { createStderrLogger } from "../src/util/logger.js";

class FakeReadlineParser extends EventEmitter {
  private readonly delimiter: string;
  private readonly encoding: BufferEncoding;
  private carry = "";

  constructor(opts?: { delimiter?: string; encoding?: BufferEncoding }) {
    super();
    this.delimiter = opts?.delimiter ?? "\n";
    this.encoding = opts?.encoding ?? "utf8";
  }

  pushChunk(chunk: Buffer): void {
    this.carry += chunk.toString(this.encoding);
    let idx = this.carry.indexOf(this.delimiter);
    while (idx >= 0) {
      const line = this.carry.slice(0, idx + this.delimiter.length);
      this.emit("data", line);
      this.carry = this.carry.slice(idx + this.delimiter.length);
      idx = this.carry.indexOf(this.delimiter);
    }
  }
}

class FakeSerialPort extends EventEmitter {
  static instances = new Map<string, FakeSerialPort>();

  static async list() {
    return [
      {
        path: "COM1",
        manufacturer: "fake",
        serialNumber: "1",
        pnpId: undefined,
        locationId: undefined,
        productId: undefined,
        vendorId: undefined
      }
    ];
  }

  isOpen = false;
  path: string;
  writes: Buffer[] = [];

  constructor(options: Record<string, unknown>) {
    super();
    this.path = String(options.path);
    FakeSerialPort.instances.set(this.path, this);
  }

  open(callback?: (error: Error | null) => void): void {
    this.isOpen = true;
    callback?.(null);
    this.emit("open");
  }

  close(callback?: (error: Error | null) => void): void {
    this.isOpen = false;
    callback?.(null);
    this.emit("close");
  }

  write(chunk: Buffer, callback?: (error: Error | null) => void): boolean {
    this.writes.push(Buffer.from(chunk));
    callback?.(null);
    return true;
  }

  drain(callback?: (error: Error | null) => void): void {
    callback?.(null);
  }

  flush(callback?: (error: Error | null) => void): void {
    callback?.(null);
  }

  pipe<T extends NodeJS.WritableStream>(destination: T): T {
    this.on("data", (chunk: Buffer) => {
      (destination as unknown as FakeReadlineParser).pushChunk(Buffer.from(chunk));
    });
    return destination;
  }

  injectData(data: string): void {
    this.emit("data", Buffer.from(data, "utf8"));
  }
}

describe("SerialManager with mock port", () => {
  function createManager(config: AppConfig) {
    return new SerialManager(
      () => config,
      createStderrLogger("error"),
      {
        SerialPortClass: FakeSerialPort as never,
        ReadlineParserClass: FakeReadlineParser as never
      }
    );
  }

  const baseConfig: AppConfig = {
    devices: {
      dev1: {
        port: "COM1",
        baudrate: 9600,
        bytesize: 8,
        parity: "none",
        stopbits: 1,
        rtscts: false,
        dsrdtr: false,
        xonxoff: false,
        encoding: "utf8",
        newline: "\n",
        read_mode: "line",
        read_timeout_ms: 500,
        max_buffer_bytes: 1024
      }
    }
  };

  it("opens and reads data", async () => {
    const manager = createManager(baseConfig);
    const opened = await manager.open("dev1");
    expect(opened.ok).toBe(true);

    const port = FakeSerialPort.instances.get("COM1") as FakeSerialPort;
    port.injectData("hello\n");

    const read = await manager.read("dev1", "line", 500);
    expect(read.ok).toBe(true);
    expect(read.data.data).toBe("hello\n");

    await manager.close("dev1");
  });

  it("writes and request matches delimiter", async () => {
    const manager = createManager(baseConfig);
    await manager.open("dev1");

    const port = FakeSerialPort.instances.get("COM1") as FakeSerialPort;

    const pending = manager.request("dev1", "PING", { type: "delimiter", delimiter: "\n" }, 800, true);
    setTimeout(() => {
      port.injectData("OK\n");
    }, 20);

    const result = await pending;
    expect(result.ok).toBe(true);
    expect(result.data.response).toBe("OK\n");

    const written = Buffer.concat(port.writes).toString("utf8");
    expect(written).toContain("PING\n");

    await manager.close("dev1");
  });

  it("times out when no response", async () => {
    const manager = createManager(baseConfig);
    await manager.open("dev1");
    const result = await manager.request("dev1", "PING", { type: "delimiter", delimiter: "\n" }, 50, true);
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("REQUEST_TIMEOUT");
    await manager.close("dev1");
  });
});
