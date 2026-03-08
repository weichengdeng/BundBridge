#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import { parseArgs } from "node:util";
import express from "express";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { loadConfig, type AppConfig } from "./config/config.js";
import { createStderrLogger } from "./util/logger.js";
import { SerialManager } from "./serial/SerialManager.js";
import { createBaudBridgeMcpServer } from "./mcp/server.js";
import { startAdminServer, type StartedAdminServer } from "./admin/adminServer.js";
import { AiManager } from "./ai/aiManager.js";

interface CliOptions {
  transport: "stdio" | "streamable-http";
  host: string;
  port: number;
  config?: string;
  adminHttp: boolean;
  adminHost: string;
  adminPort: number;
}

interface SessionEntry {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
}

const HELP_TEXT = `BaudBridge MCP Server

Usage:
  baudbridge-mcp [options]

Options:
  --transport stdio|streamable-http  MCP transport (default: stdio)
  --host <host>                      Streamable HTTP bind host (default: 127.0.0.1)
  --port <port>                      Streamable HTTP bind port (default: 3000)
  --config <path>                    Config file path (overrides BAUDBRIDGE_CONFIG)
  --admin-http                       Enable Admin Web UI/API
  --admin-host <host>                Admin HTTP bind host (default: 127.0.0.1)
  --admin-port <port>                Admin HTTP bind port (default: 8787)
  --help                             Show this help
`;

async function main(): Promise<void> {
  const cli = parseCliArgs();
  if (!cli) {
    process.exitCode = 2;
    return;
  }

  const logger = createStderrLogger(process.env.BAUDBRIDGE_LOG_LEVEL);
  const loaded = await loadConfig({ cliConfigPath: cli.config, env: process.env, cwd: process.cwd() });

  let currentConfig: AppConfig = loaded.config;
  const getConfig = () => currentConfig;
  const setConfig = (next: AppConfig) => {
    currentConfig = next;
  };

  const serialManager = new SerialManager(getConfig, logger);

  let adminServer: StartedAdminServer | undefined;
  let stdioServer: McpServer | undefined;
  let streamableHttpServer: HttpServer | undefined;
  const sessions = new Map<string, SessionEntry>();

  let shuttingDown = false;
  const shutdown = async (reason: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info("Shutting down", { reason });

    try {
      if (adminServer) {
        await adminServer.close();
      }

      for (const [sessionId, entry] of sessions) {
        await entry.transport.close();
        await entry.server.close();
        sessions.delete(sessionId);
      }

      if (streamableHttpServer) {
        await new Promise<void>((resolve, reject) => {
          streamableHttpServer?.close((error) => {
            if (error) {
              reject(error);
              return;
            }
            resolve();
          });
        });
      }

      if (stdioServer) {
        await stdioServer.close();
      }

      await serialManager.shutdown();
    } catch (error) {
      logger.error("Shutdown error", { error: error instanceof Error ? error.message : String(error) });
    }
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("uncaughtException", async (error) => {
    logger.error("Uncaught exception", { error: error.message, stack: error.stack });
    await shutdown("uncaughtException");
    process.exit(1);
  });

  if (cli.adminHttp) {
    const aiManager = new AiManager(
      process.env.BAUDBRIDGE_OLLAMA_URL,
      process.env.BAUDBRIDGE_OLLAMA_MODEL,
    );
    // Detect in background — don't block startup
    aiManager.detect().catch((e) =>
      logger.warn("AI backend detection failed", { error: e instanceof Error ? e.message : String(e) })
    );

    adminServer = await startAdminServer({
      serialManager,
      logger,
      configPath: loaded.path,
      getConfig,
      setConfig,
      host: cli.adminHost,
      port: cli.adminPort,
      token: process.env.BAUDBRIDGE_ADMIN_TOKEN,
      aiManager,
    });
    logger.info("Admin UI ready", { url: adminServer.url });
  }

  if (cli.transport === "stdio") {
    const server = createBaudBridgeMcpServer({ serialManager, getConfig, logger });
    const transport = new StdioServerTransport();
    await server.connect(transport);
    stdioServer = server;
    logger.info("MCP started in stdio mode");
    return;
  }

  const app = createMcpExpressApp({ host: cli.host });
  app.use(express.json({ limit: "4mb" }));

  app.post("/mcp", async (req, res) => {
    try {
      const sessionHeader = req.headers["mcp-session-id"];
      const sessionId = Array.isArray(sessionHeader) ? sessionHeader[0] : sessionHeader;

      if (sessionId && sessions.has(sessionId)) {
        const entry = sessions.get(sessionId) as SessionEntry;
        await entry.transport.handleRequest(req, res, req.body);
        return;
      }

      if (!sessionId && isInitializeRequest(req.body)) {
        const server = createBaudBridgeMcpServer({ serialManager, getConfig, logger });

        let transport: StreamableHTTPServerTransport;
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (newSessionId) => {
            sessions.set(newSessionId, { transport, server });
          }
        });

        transport.onclose = () => {
          if (transport.sessionId) {
            sessions.delete(transport.sessionId);
          }
          void server.close();
        };

        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
        return;
      }

      res.status(400).json({
        jsonrpc: "2.0",
        error: {
          code: -32000,
          message: "Bad Request: Missing or invalid mcp-session-id"
        },
        id: null
      });
    } catch (error) {
      logger.error("Streamable HTTP POST error", { error: error instanceof Error ? error.message : String(error) });
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: {
            code: -32603,
            message: "Internal server error"
          },
          id: null
        });
      }
    }
  });

  app.get("/mcp", async (req, res) => {
    const sessionHeader = req.headers["mcp-session-id"];
    const sessionId = Array.isArray(sessionHeader) ? sessionHeader[0] : sessionHeader;

    if (!sessionId || !sessions.has(sessionId)) {
      res.status(400).json({
        jsonrpc: "2.0",
        error: {
          code: -32000,
          message: "Bad Request: Missing or invalid mcp-session-id"
        },
        id: null
      });
      return;
    }

    try {
      const entry = sessions.get(sessionId) as SessionEntry;
      await entry.transport.handleRequest(req, res);
    } catch (error) {
      logger.error("Streamable HTTP GET error", { error: error instanceof Error ? error.message : String(error) });
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: {
            code: -32603,
            message: "Internal server error"
          },
          id: null
        });
      }
    }
  });

  streamableHttpServer = createServer(app);
  await new Promise<void>((resolve, reject) => {
    streamableHttpServer?.once("error", reject);
    streamableHttpServer?.listen(cli.port, cli.host, () => resolve());
  });

  logger.info("MCP started in streamable-http mode", { endpoint: `http://${cli.host}:${cli.port}/mcp` });
}

function parseCliArgs(): CliOptions | null {
  const parsed = parseArgs({
    options: {
      transport: { type: "string" },
      host: { type: "string" },
      port: { type: "string" },
      config: { type: "string" },
      "admin-http": { type: "boolean" },
      "admin-host": { type: "string" },
      "admin-port": { type: "string" },
      help: { type: "boolean", short: "h" }
    },
    strict: true,
    allowPositionals: false
  });

  if (parsed.values.help) {
    process.stderr.write(`${HELP_TEXT}\n`);
    return null;
  }

  const transport = (parsed.values.transport ?? "stdio") as "stdio" | "streamable-http";
  if (transport !== "stdio" && transport !== "streamable-http") {
    throw new Error(`Unsupported transport: ${transport}`);
  }

  return {
    transport,
    host: parsed.values.host ?? "127.0.0.1",
    port: toPort(parsed.values.port, 3000),
    config: parsed.values.config,
    adminHttp: Boolean(parsed.values["admin-http"]),
    adminHost: parsed.values["admin-host"] ?? "127.0.0.1",
    adminPort: toPort(parsed.values["admin-port"], 8787)
  };
}

function toPort(value: string | undefined, fallback: number): number {
  if (!value) {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) {
    throw new Error(`Invalid port: ${value}`);
  }
  return parsed;
}

main().catch((error) => {
  process.stderr.write(`Fatal: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
