import { z } from "zod";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { BridgeResult } from "../util/result.js";
import type { Logger } from "../util/logger.js";
import type { AppConfig } from "../config/config.js";
import type { SerialManager } from "../serial/SerialManager.js";

const resultSchema = z.object({
  ok: z.boolean(),
  data: z.record(z.string(), z.unknown()),
  error: z.object({
    code: z.string(),
    message: z.string(),
    hints: z.array(z.string())
  }).optional(),
  text: z.string()
});

const openInputSchema = z.object({
  alias: z.string().min(1),
  force: z.boolean().optional(),
  port: z.string().optional(),
  baudrate: z.number().int().positive().optional(),
  bytesize: z.union([z.literal(5), z.literal(6), z.literal(7), z.literal(8)]).optional(),
  parity: z.union([z.literal("none"), z.literal("even"), z.literal("odd"), z.literal("mark"), z.literal("space")]).optional(),
  stopbits: z.union([z.literal(1), z.literal(2)]).optional(),
  rtscts: z.boolean().optional(),
  dsrdtr: z.boolean().optional(),
  xonxoff: z.boolean().optional(),
  encoding: z.union([z.literal("utf8"), z.literal("ascii"), z.literal("latin1"), z.literal("hex"), z.literal("base64")]).optional(),
  newline: z.string().optional(),
  read_mode: z.union([z.literal("line"), z.literal("bytes")]).optional(),
  read_timeout_ms: z.number().int().positive().optional(),
  max_buffer_bytes: z.number().int().positive().optional()
});

export function createBaudBridgeMcpServer(options: {
  serialManager: SerialManager;
  getConfig: () => AppConfig;
  logger: Logger;
}): McpServer {
  const { serialManager, getConfig, logger } = options;

  const server = new McpServer({
    name: "BaudBridge",
    version: "0.1.0"
  });

  server.registerTool(
    "serial.list_ports",
    {
      description: "List available serial ports on host",
      outputSchema: resultSchema
    },
    async () => toToolResult(await serialManager.listPorts())
  );

  server.registerTool(
    "serial.list_devices",
    {
      description: "List configured aliases and open status",
      outputSchema: resultSchema
    },
    async () => toToolResult(await serialManager.listDevices())
  );

  server.registerTool(
    "serial.open",
    {
      description: "Open serial device by alias with optional overrides",
      inputSchema: openInputSchema,
      outputSchema: resultSchema
    },
    async (input) => {
      const { alias, force, ...overrides } = input;
      return toToolResult(await serialManager.open(alias, overrides, force ?? false));
    }
  );

  server.registerTool(
    "serial.close",
    {
      description: "Close serial device by alias",
      inputSchema: z.object({ alias: z.string().min(1) }),
      outputSchema: resultSchema
    },
    async ({ alias }) => toToolResult(await serialManager.close(alias))
  );

  server.registerTool(
    "serial.write",
    {
      description: "Write bytes/string to serial device",
      inputSchema: z.object({
        alias: z.string().min(1),
        data: z.string(),
        encoding: z.union([z.literal("utf8"), z.literal("ascii"), z.literal("latin1"), z.literal("hex"), z.literal("base64")]).optional(),
        append_newline: z.boolean().optional(),
        as_hex: z.boolean().optional()
      }),
      outputSchema: resultSchema
    },
    async ({ alias, data, encoding, append_newline, as_hex }) => {
      return toToolResult(await serialManager.write(alias, data, encoding, append_newline ?? false, as_hex ?? false));
    }
  );

  server.registerTool(
    "serial.read",
    {
      description: "Read line/bytes with timeout",
      inputSchema: z.object({
        alias: z.string().min(1),
        mode: z.union([z.literal("line"), z.literal("bytes")]).optional(),
        timeout_ms: z.number().int().positive().optional(),
        max_bytes: z.number().int().positive().optional(),
        delimiter: z.string().optional()
      }),
      outputSchema: resultSchema
    },
    async ({ alias, mode, timeout_ms, max_bytes, delimiter }) => {
      return toToolResult(await serialManager.read(alias, mode, timeout_ms, max_bytes, delimiter));
    }
  );

  server.registerTool(
    "serial.request",
    {
      description: "Write request and wait for delimiter/regex response",
      inputSchema: z.object({
        alias: z.string().min(1),
        request: z.string(),
        expect: z.object({
          type: z.union([z.literal("delimiter"), z.literal("regex")]),
          delimiter: z.string().optional(),
          regex: z.string().optional(),
          flags: z.string().optional()
        }),
        timeout_ms: z.number().int().positive().optional(),
        append_newline: z.boolean().optional()
      }),
      outputSchema: resultSchema
    },
    async ({ alias, request, expect, timeout_ms, append_newline }) => {
      return toToolResult(await serialManager.request(alias, request, expect, timeout_ms, append_newline ?? true));
    }
  );

  server.registerTool(
    "serial.status",
    {
      description: "Show status and stats for alias",
      inputSchema: z.object({ alias: z.string().min(1) }),
      outputSchema: resultSchema
    },
    async ({ alias }) => toToolResult(await serialManager.status(alias))
  );

  server.registerTool(
    "serial.flush",
    {
      description: "Flush serial buffers",
      inputSchema: z.object({
        alias: z.string().min(1),
        direction: z.union([z.literal("in"), z.literal("out"), z.literal("both")]).default("both")
      }),
      outputSchema: resultSchema
    },
    async ({ alias, direction }) => toToolResult(await serialManager.flush(alias, direction))
  );

  const resourceTemplate = new ResourceTemplate("serial://{alias}/tail", {
    list: async () => {
      const aliases = Object.keys(getConfig().devices);
      return {
        resources: aliases.map((alias) => ({
          name: `${alias} tail`,
          uri: `serial://${encodeURIComponent(alias)}/tail?bytes=4096`,
          mimeType: "application/json",
          description: `Tail data for serial alias ${alias}`
        }))
      };
    }
  });

  server.registerResource(
    "serial-tail",
    resourceTemplate,
    {
      mimeType: "application/json",
      description: "Read recent bytes from ring buffer"
    },
    async (uri, vars) => {
      const aliasRaw = Array.isArray(vars.alias) ? vars.alias[0] : vars.alias;
      const alias = decodeURIComponent(aliasRaw ?? "");
      const bytesParam = Number(uri.searchParams.get("bytes") ?? "4096");
      const bytes = Number.isFinite(bytesParam) ? Math.max(1, Math.min(bytesParam, 1024 * 1024)) : 4096;
      const encoding = (uri.searchParams.get("encoding") ?? "utf8") as BufferEncoding;

      const result = await serialManager.tail(alias, bytes, encoding);
      return {
        contents: [
          {
            uri: uri.toString(),
            mimeType: "application/json",
            text: JSON.stringify(result, null, 2)
          }
        ]
      };
    }
  );

  logger.debug("MCP tools/resources registered", { tools: 9 });
  return server;
}

function toToolResult(result: BridgeResult<Record<string, unknown>>) {
  return {
    content: [
      {
        type: "text" as const,
        text: result.text
      }
    ],
    structuredContent: result,
    isError: !result.ok
  };
}
