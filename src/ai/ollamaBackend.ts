import type { AnalysisRequest, AnalysisResult } from "./types.js";
import { buildMessages } from "./prompts.js";

export class OllamaBackend {
  readonly type = "ollama" as const;

  constructor(
    readonly baseUrl: string = "http://127.0.0.1:11434",
    readonly model: string = "qwen2.5:0.5b",
  ) {}

  async check(): Promise<boolean> {
    try {
      const res = await fetch(`${this.baseUrl}/api/tags`, {
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) return false;
      const body = await res.json() as { models?: Array<{ name: string }> };
      const base = this.model.split(":")[0];
      return Boolean(body.models?.some((m) => m.name.startsWith(base)));
    } catch {
      return false;
    }
  }

  async analyze(req: AnalysisRequest): Promise<AnalysisResult> {
    const start = Date.now();
    const messages = buildMessages(req);

    const res = await fetch(`${this.baseUrl}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: this.model,
        messages,
        stream: false,
        options: { num_predict: req.maxTokens ?? 400, temperature: 0.3 },
      }),
      signal: AbortSignal.timeout(60_000),
    });

    if (!res.ok) throw new Error(`Ollama ${res.status}: ${await res.text()}`);
    const body = await res.json() as { message: { content: string } };

    return {
      analysis: body.message.content.trim(),
      backend: "ollama",
      model: this.model,
      durationMs: Date.now() - start,
    };
  }
}
