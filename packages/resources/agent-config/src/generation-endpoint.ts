/** 空基址的展示与实际调用必须一致。 */
export const DEFAULT_GENERATION_URL = "https://api.openai.com/v1";

/** 返回规范化地址，空字符串保留默认地址语义，非法输入返回 null。 */
export function normalizeBaseUrl(value: string) {
  const raw = value.trim();
  if (!raw) return "";
  if (raw.length > 2048 || !/^https?:\/\/[^/]/i.test(raw) || /[?#\\\s]/.test(raw) || !URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (url.username || url.password) return null;
  const normalized = url.href.replace(/\/+$/, "");
  return normalized.length <= 2048 ? normalized : null;
}
