// Keep the UTF-16 budget without splitting a supplementary code point.
export function textPrefix(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const boundary = text.codePointAt(limit - 1) ?? 0;
  return text.slice(0, boundary > 0xffff ? limit - 1 : limit);
}
