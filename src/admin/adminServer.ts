import { createServer, type Server as HttpServer } from "node:http";
import { fileURLToPath } from "node:url";
import express, { type Request, type Response, type NextFunction } from "express";
import { AppConfigSchema, DeviceConfigSchema, saveConfig, type AppConfig } from "../config/config.js";
import type { Logger } from "../util/logger.js";
import type { SerialManager } from "../serial/SerialManager.js";
import { errResult, okResult, type BridgeResult } from "../util/result.js";
import type { AiManager } from "../ai/aiManager.js";
import type { DownloadProgress } from "../ai/types.js";

const uiHtmlPath = fileURLToPath(new URL("./ui.html", import.meta.url));
const uiJsPath = fileURLToPath(new URL("./ui.js", import.meta.url));

export interface AdminServerOptions {
  serialManager: SerialManager;
  logger: Logger;
  configPath: string;
  getConfig: () => AppConfig;
  setConfig: (next: AppConfig) => void;
  host: string;
  port: number;
  token?: string;
  aiManager?: AiManager;
}

export interface StartedAdminServer {
  app: express.Express;
  server: HttpServer;
  url: string;
  close: () => Promise<void>;
}

export async function startAdminServer(options: AdminServerOptions): Promise<StartedAdminServer> {
  const app = express();
  app.use(express.json({ limit: "1mb" }));

  app.get("/ui", (_req, res) => {
    res.sendFile(uiHtmlPath);
  });

  app.get("/ui.js", (_req, res) => {
    res.type("application/javascript").sendFile(uiJsPath);
  });

  app.use("/api", buildAuthMiddleware(options.token));

  app.get("/api/ports", async (_req, res) => {
    sendBridge(res, await options.serialManager.listPorts());
  });

  app.get("/api/config", (_req, res) => {
    sendBridge(
      res,
      okResult({ config: options.getConfig(), config_path: options.configPath }, "Loaded current config.")
    );
  });

  app.put("/api/config", async (req, res) => {
    try {
      const payload = req.body?.config ?? req.body;
      const forceReopen = Boolean(req.body?.force_reopen);
      const parsed = AppConfigSchema.parse(payload);
      await saveConfig(options.configPath, parsed);
      options.setConfig(parsed);

      const listResult = await options.serialManager.listDevices();
      const reopenCandidates = listResult.data.devices.filter((item) => item.open).map((item) => item.alias);

      const reopenResults: Array<{ alias: string; ok: boolean; text: string }> = [];
      if (forceReopen) {
        for (const alias of reopenCandidates) {
          const reopened = await options.serialManager.open(alias, undefined, true);
          reopenResults.push({ alias, ok: reopened.ok, text: reopened.text });
        }
      }

      sendBridge(
        res,
        okResult(
          {
            config: parsed,
            saved_to: options.configPath,
            reopen_candidates: reopenCandidates,
            force_reopen_applied: forceReopen,
            reopen_results: reopenResults
          },
          forceReopen ? "Config saved and reopen attempted." : "Config saved and hot-reloaded."
        )
      );
    } catch (error) {
      sendBridge(
        res,
        errResult(
          "BAD_CONFIG",
          "Configuration validation failed.",
          [error instanceof Error ? error.message : "Invalid payload"],
          { config: null },
          "Invalid configuration payload."
        )
      );
    }
  });

  app.get("/api/devices", async (_req, res) => {
    sendBridge(res, await options.serialManager.listDevices());
  });

  app.post("/api/devices/:alias/open", async (req, res) => {
    const alias = req.params.alias;
    const force = Boolean(req.body?.force);

    let overrides: Partial<AppConfig["devices"][string]> | undefined;
    if (req.body?.overrides) {
      overrides = DeviceConfigSchema.partial().parse(req.body.overrides);
    }

    sendBridge(res, await options.serialManager.open(alias, overrides, force));
  });

  app.post("/api/devices/:alias/close", async (req, res) => {
    const alias = req.params.alias;
    sendBridge(res, await options.serialManager.close(alias));
  });

  app.get("/api/devices/:alias/status", async (req, res) => {
    const alias = req.params.alias;
    sendBridge(res, await options.serialManager.status(alias));
  });

  app.get("/api/devices/:alias/tail", async (req, res) => {
    const alias = req.params.alias;
    const maxBytes = parseInt(String(req.query.max_bytes ?? "4096"), 10);
    const encoding = String(req.query.encoding ?? "utf8") as BufferEncoding;
    sendBridge(res, await options.serialManager.tail(alias, maxBytes, encoding));
  });

  // ── AI routes ─────────────────────────────────────────────────────────────
  const ai = options.aiManager;

  app.get("/api/ai/status", async (_req, res) => {
    if (!ai) { res.json({ ok: true, data: { active: "none", ollama: { available: false }, transformers: { available: false, cached: false, loading: false } } }); return; }
    try {
      const status = await ai.status();
      res.json({ ok: true, data: status });
    } catch (e) {
      res.json({ ok: false, error: { message: String(e) } });
    }
  });

  app.post("/api/ai/analyze", async (req, res) => {
    if (!ai) { res.json({ ok: false, error: { message: "AI module not configured." } }); return; }
    try {
      const result = await ai.analyze(req.body ?? {});
      res.json({ ok: true, data: result });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      res.json({ ok: false, error: { message: msg } });
    }
  });

  app.post("/api/ai/setup/download", (_req, res) => {
    if (!ai) { res.json({ ok: false, error: { message: "AI module not configured." } }); return; }
    if (ai.transformers.loading) {
      res.json({ ok: true, data: { status: "already_loading" } });
      return;
    }
    // Fire-and-forget; progress is streamed via SSE
    ai.downloadAndLoad().catch((e) => {
      options.logger.error("Model download failed", { error: e instanceof Error ? e.message : String(e) });
    });
    res.json({ ok: true, data: { status: "started" } });
  });

  app.get("/api/ai/setup/progress", (req, res) => {
    if (!ai) { res.status(404).end(); return; }
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders();

    const send = (data: unknown) => res.write(`data: ${JSON.stringify(data)}\n\n`);

    const onProgress = (e: DownloadProgress) => {
      send(e);
      if (e.status === "ready" || e.status === "error") {
        ai.downloadEmitter.off("progress", onProgress);
        res.end();
      }
    };

    ai.downloadEmitter.on("progress", onProgress);
    req.on("close", () => ai.downloadEmitter.off("progress", onProgress));
  });
  // ── end AI routes ──────────────────────────────────────────────────────────

  app.post("/api/devices/:alias/write", async (req, res) => {
    const alias = req.params.alias;
    const payload = req.body ?? {};
    sendBridge(
      res,
      await options.serialManager.write(
        alias,
        String(payload.data ?? ""),
        payload.encoding,
        Boolean(payload.append_newline),
        Boolean(payload.as_hex)
      )
    );
  });

  app.post("/api/devices/:alias/request", async (req, res) => {
    const alias = req.params.alias;
    const payload = req.body ?? {};
    sendBridge(
      res,
      await options.serialManager.request(
        alias,
        String(payload.request ?? ""),
        {
          type: payload.expect?.type === "regex" ? "regex" : "delimiter",
          delimiter: payload.expect?.delimiter,
          regex: payload.expect?.regex,
          flags: payload.expect?.flags
        },
        typeof payload.timeout_ms === "number" ? payload.timeout_ms : undefined,
        payload.append_newline !== undefined ? Boolean(payload.append_newline) : true
      )
    );
  });

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    options.logger.error("Admin API error", { error: error instanceof Error ? error.message : String(error) });
    sendBridge(
      res,
      errResult(
        "ADMIN_INTERNAL_ERROR",
        "Admin API internal error.",
        [error instanceof Error ? error.message : "Unknown error"],
        {},
        "Admin API internal error."
      )
    );
  });

  const server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => resolve());
  });

  const url = `http://${options.host}:${options.port}/ui`;
  options.logger.info("Admin UI started", { url });

  return {
    app,
    server,
    url,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
    }
  };
}

function buildAuthMiddleware(token?: string) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!token) {
      next();
      return;
    }

    const header = req.header("authorization") ?? "";
    if (header === `Bearer ${token}`) {
      next();
      return;
    }

    sendBridge(
      res.status(401),
      errResult("UNAUTHORIZED", "Missing or invalid admin token.", ["Set Authorization: Bearer <token>."], {}, "Unauthorized")
    );
  };
}

function sendBridge<T extends Record<string, unknown>>(res: Response, result: BridgeResult<T>): void {
  res.json(result);
}
