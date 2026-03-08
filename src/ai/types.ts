export interface AnalysisRequest {
  data: string;
  alias?: string;
  context?: string;
  maxTokens?: number;
}

export interface AnalysisResult {
  analysis: string;
  backend: "ollama" | "transformers";
  model: string;
  durationMs: number;
}

export interface AiStatusResponse {
  ollama: {
    available: boolean;
    model: string;
    url: string;
  };
  transformers: {
    available: boolean;  // library installed
    model: string;
    cached: boolean;     // weights downloaded locally
    loading: boolean;
  };
  active: "ollama" | "transformers" | "none";
}

export type DownloadProgress = {
  status: "initiate" | "download" | "progress" | "done" | "ready" | "error";
  file?: string;
  progress?: number;   // 0–100
  loaded?: number;
  total?: number;
  error?: string;
};
