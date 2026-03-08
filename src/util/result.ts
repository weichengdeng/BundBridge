export interface BridgeError {
  [key: string]: unknown;
  code: string;
  message: string;
  hints: string[];
}

export interface BridgeResult<T = Record<string, unknown>> {
  [key: string]: unknown;
  ok: boolean;
  data: T;
  error?: BridgeError;
  text: string;
}

export function okResult<T>(data: T, text: string): BridgeResult<T> {
  return {
    ok: true,
    data,
    text
  };
}

export function errResult<T>(code: string, message: string, hints: string[] = [], data: T, text?: string): BridgeResult<T> {
  return {
    ok: false,
    data,
    error: {
      code,
      message,
      hints
    },
    text: text ?? message
  };
}
