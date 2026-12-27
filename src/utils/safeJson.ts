export type JsonParseResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

export type JsonObjectShape = {
  [field: string]: 'string' | 'number' | 'boolean' | JsonObjectShape | [JsonObjectShape];
};

export function matchesJsonShape(value: unknown, shape: JsonObjectShape): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }

  const object = value as Record<string, unknown>;
  return Object.entries(shape).every(([key, fieldShape]) => {
    const field = object[key];
    if (field == null) return true;
    if (fieldShape === 'number') return typeof field === 'number' && Number.isFinite(field);
    if (typeof fieldShape === 'string') return typeof field === fieldShape;
    if (Array.isArray(fieldShape)) {
      return Array.isArray(field) && field.every((item) => matchesJsonShape(item, fieldShape[0]));
    }
    return matchesJsonShape(field, fieldShape);
  });
}

export function parseJsonObject<T = Record<string, unknown>>(text: string): JsonParseResult<T> {
  try {
    const value = JSON.parse(text) as T;
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return { ok: false, error: 'JSON value is not an object.' };
    }
    return { ok: true, value };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Unknown JSON parse error.',
    };
  }
}

export function parseJsonArray<T = unknown>(text: string): JsonParseResult<T[]> {
  try {
    const value = JSON.parse(text) as T[];
    if (!Array.isArray(value)) {
      return { ok: false, error: 'JSON value is not an array.' };
    }
    return { ok: true, value };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Unknown JSON parse error.',
    };
  }
}
