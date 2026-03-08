import { OllamaBackend } from "./ollamaBackend.js";
import { TransformersBackend, downloadEmitter } from "./transformersBackend.js";
import type { AnalysisRequest, AnalysisResult, AiStatusResponse } from "./types.js";

export class AiManager {
  readonly ollama: OllamaBackend;
  readonly transformers: TransformersBackend;

  private _active: "ollama" | "transformers" | "none" = "none";
  private _detected = false;

  constructor(ollamaUrl?: string, ollamaModel?: string) {
    this.ollama = new OllamaBackend(ollamaUrl, ollamaModel);
    this.transformers = new TransformersBackend();
  }

  get active() {
    return this._active;
  }

  /** Probe backends in priority order: Ollama → Transformers (cached) → none. */
  async detect(): Promise<void> {
    const [ollamaOk, libOk] = await Promise.all([
      this.ollama.check(),
      this.transformers.isLibraryAvailable(),
    ]);

    if (ollamaOk) {
      this._active = "ollama";
    } else if (libOk && this.transformers.isModelCached()) {
      this._active = "transformers";
    } else {
      this._active = "none";
    }
    this._detected = true;
  }

  async status(): Promise<AiStatusResponse> {
    const [ollamaOk, libOk] = await Promise.all([
      this.ollama.check(),
      this.transformers.isLibraryAvailable(),
    ]);
    return {
      ollama: {
        available: ollamaOk,
        model: this.ollama.model,
        url: this.ollama.baseUrl,
      },
      transformers: {
        available: libOk,
        model: this.transformers.model,
        cached: this.transformers.isModelCached(),
        loading: this.transformers.loading,
      },
      active: this._active,
    };
  }

  async analyze(req: AnalysisRequest): Promise<AnalysisResult> {
    if (!this._detected) await this.detect();

    if (this._active === "ollama")       return this.ollama.analyze(req);
    if (this._active === "transformers") return this.transformers.analyze(req);
    throw new Error("no_backend");
  }

  /** Trigger model download; after success, switch active backend to transformers. */
  async downloadAndLoad(): Promise<void> {
    if (this.transformers.loading) return; // already in progress
    await this.transformers.load();
    this._active = "transformers";
    this._detected = true;
  }

  get downloadEmitter() {
    return downloadEmitter;
  }
}
