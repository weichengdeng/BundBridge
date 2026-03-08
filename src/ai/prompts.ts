import type { AnalysisRequest } from "./types.js";

export const SYSTEM_PROMPT =
  `你是串口通信数据分析专家。收到串口原始数据后需要：
1. 识别数据格式（ASCII文本、HEX字节流、Modbus、AT指令等已知协议）
2. 解读数据内容与字段含义
3. 指出异常、校验错误或值得关注的内容
4. 给出简洁结论

回答使用中文，200字以内，简明扼要。`;

export function buildMessages(req: AnalysisRequest) {
  const lines: string[] = [
    `请分析以下串口数据：\n\`\`\`\n${req.data}\n\`\`\``,
  ];
  if (req.alias)   lines.push(`设备别名: ${req.alias}`);
  if (req.context) lines.push(`附加上下文: ${req.context}`);
  return [
    { role: "system" as const, content: SYSTEM_PROMPT },
    { role: "user"   as const, content: lines.join("\n") },
  ];
}
