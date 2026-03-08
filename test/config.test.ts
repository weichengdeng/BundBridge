import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig, resolveConfigPath, saveConfig } from "../src/config/config.js";

describe("config loader", () => {
  it("uses defaults when file missing", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "baudbridge-config-"));
    const loaded = await loadConfig({ cwd: dir });
    expect(loaded.config.devices).toEqual({});
    expect(loaded.path).toBe(path.join(dir, "baudbridge.config.yaml"));
  });

  it("resolves path priority cli > env > default", () => {
    const cwd = "/tmp/demo";
    expect(resolveConfigPath({ cwd, env: { BAUDBRIDGE_CONFIG: "env.yaml" } })).toBe(path.join(cwd, "env.yaml"));
    expect(resolveConfigPath({ cwd, env: { BAUDBRIDGE_CONFIG: "env.yaml" }, cliConfigPath: "cli.yaml" })).toBe(path.join(cwd, "cli.yaml"));
  });

  it("saves and loads yaml", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "baudbridge-config-save-"));
    const configPath = path.join(dir, "my.yaml");

    await saveConfig(configPath, {
      devices: {
        dev1: {
          port: "/dev/ttyUSB0",
          baudrate: 115200,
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
          max_buffer_bytes: 2048
        }
      }
    });

    const loaded = await loadConfig({ cliConfigPath: configPath, cwd: dir });
    expect(loaded.config.devices.dev1.port).toBe("/dev/ttyUSB0");
    expect(loaded.config.devices.dev1.baudrate).toBe(115200);
  });

  it("loads json when .json extension", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "baudbridge-config-json-"));
    const configPath = path.join(dir, "config.json");
    await writeFile(configPath, JSON.stringify({ devices: {} }), "utf8");

    const loaded = await loadConfig({ cliConfigPath: configPath, cwd: dir });
    expect(loaded.config.devices).toEqual({});
  });
});
