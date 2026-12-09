import type { Launch, Request } from "../contract.js";
import { PROCESS_CAPTURE_LIMIT_BYTES, PROCESS_TIMEOUT_MAX_MS } from "../contract.js";
import { processError } from "../errors.js";

export type RequestSnapshot = {
  readonly launch: Launch;
  readonly signal: AbortSignal | undefined;
  readonly timeoutMs: number | undefined;
  readonly strictUtf8: boolean;
  readonly maxCaptureBytesTotal: number | undefined;
};

const hasNul = (value: string): boolean => value.includes("\u0000");

const validateString = (value: unknown, field: string): string => {
  if (typeof value !== "string" || value.length === 0 || hasNul(value)) {
    throw processError("invalid-input", `${field} must be a non-empty string without NUL`);
  }
  return value;
};

const snapshotEnvironment = (
  value: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> | undefined => {
  if (value === undefined) {
    return undefined;
  }
  const entries = Object.entries(value);
  const validated: [string, string][] = [];
  for (const [key, entryValue] of entries) {
    if (
      typeof key !== "string" ||
      typeof entryValue !== "string" ||
      hasNul(key) ||
      hasNul(entryValue)
    ) {
      throw processError("invalid-input", "environment entries must be strings without NUL");
    }
    validated.push([key, entryValue]);
  }
  return Object.freeze(Object.fromEntries(validated));
};

export const snapshotRequest = (request: Request): RequestSnapshot => {
  if (request === null || typeof request !== "object") {
    throw processError("invalid-input", "request must be an object");
  }
  const command = validateString(request.command, "command");
  if (!Array.isArray(request.args)) {
    throw processError("invalid-input", "args must be an array");
  }
  const args: string[] = [];
  for (let index = 0; index < request.args.length; index += 1) {
    const arg: unknown = request.args[index];
    if (typeof arg !== "string" || hasNul(arg)) {
      throw processError("invalid-input", `args[${index}] must be a string without NUL`);
    }
    args.push(arg);
  }
  const cwd = validateString(request.cwd, "cwd");
  const environment = snapshotEnvironment(request.environment);
  const timeoutMs = request.timeoutMs;
  if (
    timeoutMs !== undefined &&
    (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > PROCESS_TIMEOUT_MAX_MS)
  ) {
    throw processError("invalid-input", "timeoutMs must be an integer in 1..2147483647");
  }
  if (request.strictUtf8 !== undefined && typeof request.strictUtf8 !== "boolean") {
    throw processError("invalid-input", "strictUtf8 must be a boolean");
  }
  const maxCaptureBytesTotal = request.maxCaptureBytesTotal;
  if (
    maxCaptureBytesTotal !== undefined &&
    (!Number.isInteger(maxCaptureBytesTotal) ||
      maxCaptureBytesTotal < 1 ||
      maxCaptureBytesTotal > PROCESS_CAPTURE_LIMIT_BYTES)
  ) {
    throw processError("invalid-input", "maxCaptureBytesTotal must be an integer in 1..4194304");
  }
  return Object.freeze({
    launch: Object.freeze({
      command,
      args: Object.freeze(args),
      cwd,
      ...(environment === undefined ? {} : { environment }),
    }),
    signal: request.signal,
    timeoutMs,
    strictUtf8: request.strictUtf8 ?? false,
    maxCaptureBytesTotal,
  });
};
