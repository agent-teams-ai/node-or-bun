export function jsonRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Expected JSON object");
  }
  return Object.fromEntries(Object.entries(value));
}
export function jsonString(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("Expected JSON string");
  }
  return value;
}
export function packageIdentity(value: unknown): { name: string; version: string } {
  const record = jsonRecord(value);
  return { name: jsonString(record.name), version: jsonString(record.version) };
}
export function packedFilename(value: unknown): string {
  if (!Array.isArray(value) || value.length !== 1) {
    throw new Error("npm pack must report exactly one archive");
  }
  const filename = jsonString(jsonRecord(value[0]).filename);
  if (!/^[A-Za-z0-9_.-]+\.tgz$/u.test(filename)) {
    throw new Error("npm pack archive filename is unsafe");
  }
  return filename;
}
