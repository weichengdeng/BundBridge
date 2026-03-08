import { spawn, spawnSync, type ChildProcessByStdio } from "node:child_process";
import { once } from "node:events";
import type { Readable } from "node:stream";
import { afterAll, describe, expect, it } from "vitest";
import { SerialManager } from "../src/serial/SerialManager.js";
import { createStderrLogger } from "../src/util/logger.js";
import type { AppConfig } from "../src/config/config.js";

const isLinux = process.platform === "linux";
const hasSocat = isLinux && spawnSync("which", ["socat"], { stdio: "ignore" }).status === 0;

const describeOrSkip = hasSocat ? describe : describe.skip;

describeOrSkip("SerialManager Linux integration (socat pty)", () => {
  let socat: ChildProcessByStdio<null, Readable, Readable> | undefined;

  afterAll(async () => {
    if (socat && !socat.killed) {
      socat.kill("SIGTERM");
      await once(socat, "exit");
    }
  });

  it("open/write/read/request across virtual serial pair", async () => {
    const [portA, portB, child] = await createPtyPair();
    socat = child;

    const config: AppConfig = {
      devices: {
        a: {
          port: portA,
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
          read_timeout_ms: 2000,
          max_buffer_bytes: 1024 * 1024
        },
        b: {
          port: portB,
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
          read_timeout_ms: 2000,
          max_buffer_bytes: 1024 * 1024
        }
      }
    };

    const manager = new SerialManager(() => config, createStderrLogger("error"));

    expect((await manager.open("a")).ok).toBe(true);
    expect((await manager.open("b")).ok).toBe(true);

    expect((await manager.write("a", "hello", "utf8", true, false)).ok).toBe(true);
    const fromB = await manager.read("b", "line", 2000, undefined, "\n");
    expect(fromB.ok).toBe(true);
    expect(fromB.data.data).toContain("hello");

    const responder = (async () => {
      const reqOnB = await manager.read("b", "line", 2000, undefined, "\n");
      if (reqOnB.ok) {
        await manager.write("b", "PONG", "utf8", true, false);
      }
    })();

    const req = await manager.request("a", "PING", { type: "delimiter", delimiter: "\n" }, 2000, true);
    await responder;

    expect(req.ok).toBe(true);
    expect(req.data.response).toContain("PONG");

    expect((await manager.close("a")).ok).toBe(true);
    expect((await manager.close("b")).ok).toBe(true);
    await manager.shutdown();
  }, 20_000);
});

async function createPtyPair(): Promise<[string, string, ChildProcessByStdio<null, Readable, Readable>]> {
  const child = spawn("socat", ["-d", "-d", "pty,raw,echo=0", "pty,raw,echo=0"], {
    stdio: ["ignore", "pipe", "pipe"]
  });

  const ports: string[] = [];

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for socat PTYs")), 10_000);

    const onData = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      const matches = Array.from(text.matchAll(/\/dev\/pts\/\d+/g)).map((m) => m[0]);
      for (const item of matches) {
        if (!ports.includes(item)) {
          ports.push(item);
        }
      }
      if (ports.length >= 2) {
        clearTimeout(timer);
        child.stderr.off("data", onData);
        resolve();
      }
    };

    child.stderr.on("data", onData);
    child.once("exit", () => {
      clearTimeout(timer);
      reject(new Error("socat exited early"));
    });
  });

  return [ports[0], ports[1], child];
}
