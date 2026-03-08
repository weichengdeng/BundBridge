import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import type { AnalysisRequest, AnalysisResult, DownloadProgress } from "./types.js";
import { buildMessages } from "./prompts.js";

export const MODEL_ID = "onnx-community/Qwen2.5-0.5B-Instruct";

/** Global progress emitter — adminServer subscribes to this for SSE streaming. */
export const downloadEmitter = new EventEmitter();

export class TransformersBackend {
  readonly type = "transformers" as const;
  readonly model = MODEL_ID;

  private pipe: unknown = null;
  private _loading = false;
  private _modelReady = false;  // set to true after first successful load

  get loading() {
    return this._loading;
  }

  /** Returns true if the @huggingface/transformers package is installed. */
  async isLibraryAvailable(): Promise<boolean> {
    try {
      // @ts-ignore – optional dependency, may not be installed
      await import("@huggingface/transformers");
      return true;
    } catch {
      return false;
    }
  }

  /** Checks the HuggingFace local cache for the model directory. */
  isModelCached(): boolean {
    // If pipe is already loaded in memory, definitely ready
    if (this._modelReady || this.pipe !== null) return true;
    try {
      const hub = join(homedir(), ".cache", "huggingface", "hub");
      const dir = `models--${MODEL_ID.replace("/", "--")}`;
      return existsSync(join(hub, dir));
    } catch {
      return false;
    }
  }

  /** Load (and if necessary download) the model.
   *  Progress events are emitted on `downloadEmitter`. */
  async load(): Promise<void> {
    if (this.pipe) return;
    if (this._loading) throw new Error("Model is already loading");

    this._loading = true;
    try {
      // Dynamic import so the package is truly optional at startup.
      // @ts-ignore – optional dependency, may not be installed
      const transformers = await import("@huggingface/transformers") as {
        pipeline: (
          task: string,
          model: string,
          opts?: Record<string, unknown>,
        ) => Promise<unknown>;
      };

      this.pipe = await transformers.pipeline("text-generation", MODEL_ID, {
        dtype: "q4",
        progress_callback: (e: DownloadProgress) => {
          downloadEmitter.emit("progress", e);
        },
      });

      downloadEmitter.emit("progress", { status: "ready" } satisfies DownloadProgress);
      this._modelReady = true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      downloadEmitter.emit("progress", { status: "error", error: msg } satisfies DownloadProgress);
      throw err;
    } finally {
      this._loading = false;
    }
  }

  async analyze(req: AnalysisRequest): Promise<AnalysisResult> {
    if (!this.pipe) await this.load();

    const start = Date.now();
    const messages = buildMessages(req);

    type PipelineFn = (
      msgs: unknown[],
      opts: Record<string, unknown>,
    ) => Promise<Array<{ generated_text: unknown }>>;

    const output = await (this.pipe as PipelineFn)(messages, {
      max_new_tokens: req.maxTokens ?? 400,
      temperature: 0.3,
      do_sample: true,
    });

    // Chat-style output: generated_text is an array of messages; last entry is assistant.
    const raw = output[0].generated_text;
    const last = Array.isArray(raw)
      ? (raw as Array<{ content?: string }>).at(-1)?.content ?? ""
      : String(raw ?? "");

    return {
      analysis: last.trim(),
      backend: "transformers",
      model: MODEL_ID,
      durationMs: Date.now() - start,
    };
  }
}
