import type {
  CompletionCause,
  Exit,
  ProcessAdapter,
  ProcessRunResult,
  Request,
  RunningProcess,
} from "../contract.js";
import { PROCESS_CLEANUP_STEP_MS } from "../contract.js";
import { ProcessRuntimeError, isProcessRuntimeError, type ProcessErrorCode } from "../errors.js";
import { createProcessExecutor } from "../executor.js";

export type ConformanceAdapterMode =
  | "normal"
  | "setup-failure"
  | "cleanup-failure"
  | "setup-cleanup-failure"
  | "pre-retain-failure"
  | "partial-hooks";

export type ConformanceAdapterFactory = (mode: ConformanceAdapterMode) => ProcessAdapter;

export type ConformanceOptions = {
  readonly adapterFactory: ConformanceAdapterFactory;
  readonly command: string;
  readonly fixturePath: string;
  readonly workingDirectory: string;
  readonly supportsSignalExit: boolean;
};

const fail = (message: string): never => {
  throw new Error(message);
};

const assert = (condition: unknown, message: string): void => {
  if (!condition) {
    fail(message);
  }
};

const expectError = async (
  code: ProcessErrorCode,
  operation: () => Promise<unknown>,
): Promise<ProcessRuntimeError> => {
  try {
    await operation();
  } catch (error) {
    if (isProcessRuntimeError(error)) {
      assert(error.code === code, `expected ${code}, received ${error.code}`);
      return error;
    }
    throw error;
  }
  return fail(`expected ${code} error`);
};

const request = (
  options: ConformanceOptions,
  mode: string,
  extra: Partial<Request> = {},
): Request => ({
  command: options.command,
  args: [options.fixturePath, mode],
  cwd: options.workingDirectory,
  environment: { PROCESS_RUNTIME_CONFORMANCE: "1" },
  ...extra,
});

const run = async (
  options: ConformanceOptions,
  adapterMode: ConformanceAdapterMode,
  input: Request,
): Promise<ProcessRunResult> => {
  return createProcessExecutor(options.adapterFactory(adapterMode)).run(input);
};

type Deferred<T> = {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
};

const deferred = <T>(): Deferred<T> => {
  let settle!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    settle = resolve;
  });
  return { promise, resolve: settle };
};

const delay = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });

const syntheticStream = (
  values: readonly Uint8Array[] = [],
  failure?: () => Promise<never>,
): AsyncIterable<Uint8Array> => ({
  async *[Symbol.asyncIterator]() {
    for (const value of values) {
      yield value;
    }
    if (failure !== undefined) {
      await failure();
    }
  },
});

const syntheticRunning = (
  exited: Promise<Exit>,
  stdout: AsyncIterable<Uint8Array>,
  stderr: AsyncIterable<Uint8Array>,
  cleanup: (cause: CompletionCause) => Promise<void>,
): RunningProcess => ({
  stdout,
  stderr,
  exited,
  cleanup,
  closeCapture: async () => {},
});

const syntheticNeverEndingStream = (): AsyncIterable<Uint8Array> => ({
  [Symbol.asyncIterator]() {
    return { next: () => new Promise<IteratorResult<Uint8Array>>(() => {}) };
  },
});

const syntheticRun = async (
  running: RunningProcess,
  syntheticRequest: Request,
): Promise<ProcessRunResult> =>
  createProcessExecutor({
    launch: async () => running,
  }).run(syntheticRequest);

const expectSyntheticError = async (
  code: ProcessErrorCode,
  operation: () => Promise<unknown>,
): Promise<ProcessRuntimeError> => expectError(code, operation);

const runArbitrationCases = async (): Promise<void> => {
  const baseRequest: Request = {
    command: "synthetic",
    args: [],
    cwd: ".",
  };

  // Detects: cancellation observed before exit is the first initiating cause;
  // a later numeric exit remains an observed fact but cannot replace it.
  {
    const controller = new AbortController();
    const exit = deferred<Exit>();
    const running = syntheticRunning(
      exit.promise,
      syntheticStream([new TextEncoder().encode("cancelled stdout\né")]),
      syntheticStream([new TextEncoder().encode("cancelled stderr\n")]),
      async () => {
        exit.resolve({ exitCode: 17, signal: null });
      },
    );
    const resultPromise = syntheticRun(running, {
      ...baseRequest,
      signal: controller.signal,
    });
    controller.abort();
    const error = await expectSyntheticError("cancelled", () => resultPromise);
    assert(
      error.facts.initiatingCause === "cancellation",
      "cancellation lost its initiating cause",
    );
    assert(
      error.facts.completionRequestedBeforeExitObservation,
      "pre-exit cancellation lost its completion-order fact",
    );
    assert(
      error.facts.observedExit?.exitCode === 17,
      "cancellation arbitration lost the observed Exit fact",
    );
    const output = error.output;
    assert(output?.stdout === "cancelled stdout\né", "cancellation lost captured stdout");
    assert(output?.stderr === "cancelled stderr\n", "cancellation lost captured stderr");
    assert(Object.isFrozen(output), "captured output can be mutated");
    for (const diagnostic of [
      error.message,
      error.stack ?? "",
      JSON.stringify(error),
      JSON.stringify(Object.fromEntries(Object.entries(error))),
    ]) {
      assert(!diagnostic.includes("cancelled stdout"), "ordinary error diagnostics exposed stdout");
      assert(!diagnostic.includes("cancelled stderr"), "ordinary error diagnostics exposed stderr");
    }
  }

  // Detects: storing the caller's mutable object lets later writes replace
  // captured facts, or leak unrelated properties through explicit output access.
  {
    const suppliedOutput = {
      stdout: "original stdout",
      stderr: "original stderr",
      extra: "private",
    };
    const error = new ProcessRuntimeError("cancelled", "cancelled", { output: suppliedOutput });
    suppliedOutput.stdout = "changed stdout";
    suppliedOutput.stderr = "changed stderr";
    assert(error.output?.stdout === "original stdout", "captured stdout was not snapshotted");
    assert(error.output?.stderr === "original stderr", "captured stderr was not snapshotted");
    assert(
      error.output !== null && !("extra" in error.output),
      "output retained unrelated caller data",
    );
  }

  // Detects: cancellation must not hide a later capture failure.
  {
    const controller = new AbortController();
    const exit = deferred<Exit>();
    const running = syntheticRunning(
      exit.promise,
      syntheticStream([], async () => {
        await delay(5);
        throw new Error("late capture failure");
      }),
      syntheticStream(),
      async () => {
        exit.resolve({ exitCode: 0, signal: null });
      },
    );
    const resultPromise = syntheticRun(running, {
      ...baseRequest,
      signal: controller.signal,
    });
    controller.abort();
    const error = await expectSyntheticError("cancelled", () => resultPromise);
    assert(
      error.facts.initiatingCause === "cancellation",
      "later capture failure replaced the first initiating cancellation",
    );
    assert(
      error.facts.lateFailureCodes.includes("stream"),
      "later capture failure was not preserved as a neutral code",
    );
  }

  // Detects: cancellation must not hide a later strict UTF-8 decode failure.
  {
    const controller = new AbortController();
    const exit = deferred<Exit>();
    const running = syntheticRunning(
      exit.promise,
      syntheticStream([new Uint8Array([0xff])]),
      syntheticStream(),
      async () => {
        exit.resolve({ exitCode: 0, signal: null });
      },
    );
    const resultPromise = syntheticRun(running, {
      ...baseRequest,
      signal: controller.signal,
      strictUtf8: true,
    });
    controller.abort();
    const error = await expectSyntheticError("cancelled", () => resultPromise);
    assert(
      error.facts.initiatingCause === "cancellation",
      "later decode failure replaced the first initiating cancellation",
    );
    assert(
      error.facts.lateFailureCodes.includes("invalid-output"),
      "later decode failure was not preserved as a neutral code",
    );
    assert(error.output === null, "strict decode failure exposed a partial decoded output pair");
  }

  // Detects: an abnormal read settlement must finish through native close, but
  // successful routine cleanup must preserve the stream's initiating reason.
  {
    let cleanupRequested = false;
    let closeRequested = false;
    const running: RunningProcess = {
      stdout: syntheticStream([], async () => {
        throw new Error("early native read failure");
      }),
      stderr: syntheticStream(),
      exited: Promise.resolve({ exitCode: 0, signal: null }),
      cleanup: async () => {
        cleanupRequested = true;
      },
      closeCapture: async () => {
        closeRequested = true;
      },
    };
    const error = await expectSyntheticError("stream", () => syntheticRun(running, baseRequest));
    assert(
      error.message.includes("stdout capture failed"),
      "abnormal capture lost its initiating reason",
    );
    assert(
      error.cause instanceof Error && error.cause.message === "early native read failure",
      "abnormal capture lost the native read cause",
    );
    assert(cleanupRequested, "abnormal capture skipped owned cleanup");
    assert(closeRequested, "abnormal capture skipped idempotent native close");
    assert(
      !error.incompleteCustody,
      "successful abnormal-error cleanup claimed incomplete custody",
    );
  }

  // Detects: an independently pending capture remains subject to the EOF
  // deadline even after the other capture has already failed.
  {
    let pendingSettled: ((result: IteratorResult<Uint8Array>) => void) | undefined;
    let closeRequested = false;
    const running: RunningProcess = {
      stdout: syntheticStream([], async () => {
        throw new Error("independent stdout read failure");
      }),
      stderr: {
        [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
          return {
            next: () =>
              new Promise<IteratorResult<Uint8Array>>((resolve) => {
                pendingSettled = resolve;
              }),
          };
        },
      },
      exited: Promise.resolve({ exitCode: 0, signal: null }),
      cleanup: async () => {},
      closeCapture: async () => {
        closeRequested = true;
        pendingSettled?.({ done: true, value: undefined });
      },
    };
    const started = performance.now();
    const error = await expectSyntheticError("cleanup", () => syntheticRun(running, baseRequest));
    const elapsed = performance.now() - started;
    assert(closeRequested, "mixed capture failure skipped forced native closure");
    assert(error.incompleteCustody, "mixed pending capture claimed release");
    assert(
      error.initiatingError instanceof Error &&
        error.initiatingError.message === "stdout capture failed",
      "mixed pending capture lost its initiating stream error",
    );
    assert(
      error.cause instanceof Error && error.cause.message === "capture EOF deadline elapsed",
      "mixed pending capture lost the EOF-deadline cause",
    );
    assert(
      elapsed >= PROCESS_CLEANUP_STEP_MS,
      `mixed pending capture bypassed the EOF deadline after ${elapsed} ms`,
    );
  }

  // Detects: rejected undefined is an explicit cleanup/close failure and is
  // retained in aggregation instead of being mistaken for successful closure.
  {
    const running: RunningProcess = {
      stdout: syntheticStream([], async () => {
        throw undefined;
      }),
      stderr: syntheticStream(),
      exited: Promise.resolve({ exitCode: 0, signal: null }),
      cleanup: async () => {
        throw undefined;
      },
      closeCapture: async () => {
        throw undefined;
      },
    };
    const error = await expectSyntheticError("cleanup", () => syntheticRun(running, baseRequest));
    assert(error.incompleteCustody, "undefined cleanup rejection claimed release");
    assert(
      error.initiatingError instanceof Error &&
        error.initiatingError.message === "stdout capture failed",
      "undefined cleanup rejection lost its initiating stream error",
    );
    const aggregate = error.cause;
    if (!(aggregate instanceof AggregateError)) {
      throw new Error("undefined cleanup rejection was not retained in aggregation");
    }
    if (aggregate.errors.length !== 2 || aggregate.errors[0] !== undefined) {
      throw new Error("undefined cleanup rejection was not retained in aggregation");
    }
    const closeFailure = aggregate.errors[1];
    assert(
      closeFailure instanceof Error &&
        Object.hasOwn(closeFailure, "cause") &&
        closeFailure.cause === undefined,
      "undefined close rejection lost its explicit cause status",
    );
  }

  // A single cleanup rejection of undefined must not be read as success.
  {
    const running = syntheticRunning(
      Promise.resolve({ exitCode: 0, signal: null }),
      syntheticStream(),
      syntheticStream(),
      async () => {
        throw undefined;
      },
    );
    const error = await expectSyntheticError("cleanup", () => syntheticRun(running, baseRequest));
    assert(error.incompleteCustody, "single undefined cleanup rejection claimed release");
    assert(error.facts.initiatingCause === "exit", "single cleanup failure lost exit facts");
  }

  // Detects: timeout remains the initiating result after late capture failure.
  {
    const exit = deferred<Exit>();
    const running = syntheticRunning(
      exit.promise,
      syntheticStream([], async () => {
        await delay(25);
        throw new Error("late timeout capture failure");
      }),
      syntheticStream(),
      async () => {
        exit.resolve({ exitCode: 0, signal: null });
      },
    );
    await expectSyntheticError("timeout", () =>
      syntheticRun(running, {
        ...baseRequest,
        timeoutMs: 5,
      }),
    );
  }

  // Detects: cleanup failure during setup rollback supersedes timeout and keeps
  // the initiating setup failure plus incomplete-custody fact.
  {
    const adapter: ProcessAdapter = {
      launch: async () => {
        await delay(20);
        throw new ProcessRuntimeError("cleanup", "setup cleanup failed", {
          cause: new Error("cleanup hook failed"),
          initiatingError: new Error("observer setup failed"),
          incompleteCustody: true,
        });
      },
    };
    const error = await expectSyntheticError("cleanup", () =>
      createProcessExecutor(adapter).run({
        ...baseRequest,
        timeoutMs: 5,
      }),
    );
    assert(error.incompleteCustody, "setup cleanup failure lost incomplete custody");
    assert(
      error.initiatingError instanceof Error &&
        error.initiatingError.message === "observer setup failed",
      "setup cleanup failure lost its initiating setup error",
    );
  }
};

const runTotalCaptureCases = async (options: ConformanceOptions): Promise<void> => {
  const captureRequest = (stdout: number, stderr: number, total?: number): Request =>
    request(options, "capture-bytes", {
      args: [options.fixturePath, "capture-bytes", String(stdout), String(stderr)],
      ...(total === undefined ? {} : { maxCaptureBytesTotal: total }),
    });
  const executor = createProcessExecutor(options.adapterFactory("normal"));

  // The old guarantee is independent per-stream capacity, not a hidden total cap.
  const defaults = await executor.run(captureRequest(4_194_304, 4_194_304));
  assert(defaults.stdout.length === 4_194_304, "default stdout capacity changed");
  assert(defaults.stderr.length === 4_194_304, "default stderr capacity changed");
  for (const [stdout, stderr, total] of [
    [0, 1, 1],
    [49_152, 16_384, 65_536],
    [2_097_152, 2_097_152, 4_194_304],
  ] as const) {
    const exact = await executor.run(captureRequest(stdout, stderr, total));
    assert(
      exact.stdout.length === stdout && exact.stderr.length === stderr,
      "exact total limit truncated output",
    );
    assert(exact.exitCode === 0, "exact total limit rejected a successful child");
  }

  let cleanupCompleted = 0;
  const originalAdapter = options.adapterFactory("normal");
  const observed = createProcessExecutor({
    launch: async (launch) => {
      const running = await originalAdapter.launch(launch);
      return {
        ...running,
        cleanup: async (cause) => {
          await running.cleanup(cause);
          cleanupCompleted += 1;
        },
      };
    },
  });
  const overflow = await expectError("output-limit", () =>
    observed.run(captureRequest(49_152, 16_385, 65_536)),
  );
  assert(cleanupCompleted === 1, "total overflow settled before original cleanup");
  assert(overflow.facts.initiatingCause === "capture", "total overflow lost its cause");
  assert(overflow.facts.outputBounded, "total overflow lost the bounded-output fact");
  assert(overflow.facts.observedExit !== null, "total overflow lost original exit observation");
  assert(
    overflow.output !== null &&
      overflow.output.stdout.length + overflow.output.stderr.length === 65_536,
    "mixed overflow did not retain exactly one combined bounded prefix",
  );
  const failedCleanup = await expectError("cleanup", () =>
    run(options, "cleanup-failure", captureRequest(49_152, 16_385, 65_536)),
  );
  assert(failedCleanup.incompleteCustody, "total overflow hid failed cleanup");
  assert(
    failedCleanup.facts.initiatingCause === "capture",
    "cleanup lost initiating total overflow",
  );

  let invalidLaunches = 0;
  const invalid = createProcessExecutor({
    launch: (launch) => {
      invalidLaunches += 1;
      return originalAdapter.launch(launch);
    },
  });
  for (const total of [0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 4_194_305]) {
    await expectError("invalid-input", () => invalid.run(captureRequest(0, 0, total)));
  }
  assert(invalidLaunches === 0, "invalid total budget reached adapter launch");

  let totalReads = 0;
  let mutableTotal = 65_536;
  const snapshotted = createProcessExecutor({
    launch: (launch) => {
      assert(totalReads === 1, "total budget was not read once before launch");
      return originalAdapter.launch(launch);
    },
  });
  const snapshotRun = snapshotted.run({
    ...captureRequest(49_152, 16_385),
    get maxCaptureBytesTotal() {
      totalReads += 1;
      return mutableTotal;
    },
  });
  mutableTotal = 4_194_304;
  await expectError("output-limit", () => snapshotRun);
  assert(totalReads === 1, "caller mutation caused a second total-budget read");

  const independent = await Promise.all([
    executor.run(captureRequest(49_152, 16_384, 65_536)),
    executor.run(captureRequest(16_384, 49_152, 65_536)),
  ]);
  for (const result of independent) {
    assert(
      result.stdout.length + result.stderr.length === 65_536,
      "concurrent runs shared their total budget",
    );
  }
};

export const runProcessRuntimeConformance = async (options: ConformanceOptions): Promise<void> => {
  await runArbitrationCases();
  await runTotalCaptureCases(options);

  const exact = await run(options, "normal", {
    ...request(options, "echo", { args: [options.fixturePath, "echo", "one", "two"] }),
    environment: { EXACT: "yes" },
  });
  assert(exact.stdout.includes('"argv":["echo","one","two"]'), "argv was not passed exactly");
  assert(
    exact.stdout.includes(`"cwd":${JSON.stringify(options.workingDirectory)}`),
    "cwd was not passed",
  );
  assert(exact.stdout.includes('"EXACT":"yes"'), "exact environment was not passed");
  assert(!exact.stdout.includes("INHERITED"), "supplied environment silently merged");

  // The omitted environment must use the launching adapter's inherited snapshot.
  // PATH is supplied by the supported test runners, unlike a test-mutated global.
  const inheritedPath = process.env.PATH;
  if (inheritedPath !== undefined) {
    const inherited = await run(options, "normal", {
      command: options.command,
      args: [options.fixturePath, "echo"],
      cwd: options.workingDirectory,
    });
    assert(
      inherited.stdout.includes(`"PATH":${JSON.stringify(inheritedPath)}`),
      "omitted environment did not inherit PATH",
    );
  }

  const mutableArgs = [options.fixturePath, "echo", "snapshot"];
  const mutableEnvironment: Record<string, string> = { EXACT: "snapshot" };
  Object.defineProperty(mutableEnvironment, "__proto__", {
    value: "snapshot",
    enumerable: true,
    writable: true,
    configurable: true,
  });
  let snapshotWasFrozen = false;
  let snapshotOwnProto = false;
  const adapter = options.adapterFactory("normal");
  const snapshotRun = createProcessExecutor({
    launch: async (launch) => {
      snapshotWasFrozen =
        Object.isFrozen(launch) &&
        Object.isFrozen(launch.args) &&
        Object.isFrozen(launch.environment);
      snapshotOwnProto =
        launch.environment !== undefined &&
        Object.hasOwn(launch.environment, "__proto__") &&
        launch.environment["__proto__"] === "snapshot";
      return adapter.launch(launch);
    },
  }).run({
    command: options.command,
    args: mutableArgs,
    cwd: options.workingDirectory,
    environment: mutableEnvironment,
  });
  mutableArgs[2] = "mutated";
  mutableEnvironment.EXACT = "mutated";
  Object.defineProperty(mutableEnvironment, "__proto__", {
    value: "mutated",
    enumerable: true,
    writable: true,
    configurable: true,
  });
  const snapshot = await snapshotRun;
  assert(snapshotWasFrozen, "request snapshot was not frozen");
  assert(snapshot.stdout.includes('"argv":["echo","snapshot"]'), "args changed after run entry");
  assert(snapshot.stdout.includes('"EXACT":"snapshot"'), "environment changed after run entry");
  assert(snapshotOwnProto, "own __proto__ environment key was not preserved");

  const concurrent = await run(options, "normal", request(options, "concurrent"));
  assert(concurrent.stdout === "out-0out-1out-2", "concurrent stdout was reordered or truncated");
  assert(concurrent.stderr === "err-0err-1err-2", "concurrent stderr was reordered or truncated");

  const numeric = await run(
    options,
    "normal",
    request(options, "exit", { args: [options.fixturePath, "exit", "7"] }),
  );
  assert(numeric.exitCode === 7 && numeric.signal === null, "numeric exit facts changed");
  assert(
    numeric.facts.initiatingCause === "exit",
    "numeric exit lost its neutral result classification",
  );
  assert(numeric.facts.observedExit?.exitCode === 7, "numeric result lost its observed Exit fact");
  assert(numeric.facts.outputBounded, "normal capture did not retain bounded-output status");

  const signal = await run(options, "normal", request(options, "signal"));
  if (options.supportsSignalExit) {
    assert(
      signal.exitCode === null && signal.signal !== null,
      "signal exit facts were not preserved",
    );
  }

  const split = await run(options, "normal", request(options, "split-utf8"));
  assert(split.stdout === "AéB", "split UTF-8 bytes were decoded too early");

  const exactLimit = await run(options, "normal", request(options, "limit"));
  assert(
    new TextEncoder().encode(exactLimit.stdout).byteLength === 4 * 1024 * 1024,
    "4 MiB capture limit rejected valid output",
  );

  const invalidReplacement = await run(options, "normal", request(options, "invalid-utf8"));
  assert(invalidReplacement.stdout === "\uFFFD", "default UTF-8 replacement was not explicit");
  const strictDecodeFailure = await expectError("invalid-output", () =>
    run(options, "normal", {
      ...request(options, "invalid-utf8"),
      strictUtf8: true,
    }),
  );
  assert(
    strictDecodeFailure.facts.initiatingCause === "decode",
    "strict decode lost its initiating cause",
  );
  assert(
    strictDecodeFailure.facts.lateFailureCodes.includes("invalid-output"),
    "strict decode code was not retained",
  );

  const overflowFailure = await expectError("output-limit", () =>
    run(options, "normal", request(options, "overflow")),
  );
  assert(
    overflowFailure.facts.initiatingCause === "capture",
    "overflow lost its capture classification",
  );
  assert(overflowFailure.facts.outputBounded, "overflow lost bounded-output status");
  assert(
    overflowFailure.output?.stdout.length === 4 * 1024 * 1024,
    "error output lost its bounded capture prefix",
  );
  await expectError("invalid-input", async () => {
    options.adapterFactory("partial-hooks");
  });
  await expectError("invalid-input", async () =>
    run(options, "normal", {
      ...request(options, "echo"),
      command: "",
    }),
  );
  await expectError("invalid-input", async () =>
    run(options, "normal", {
      ...request(options, "echo"),
      timeoutMs: 0,
    }),
  );
  // Detects: sparse argv holes must reject before any adapter launch.
  {
    const sparseAdapter = options.adapterFactory("normal");
    let launchCount = 0;
    const sparseArgs: string[] = [];
    sparseArgs.length = 1;
    await expectError("invalid-input", () =>
      createProcessExecutor({
        launch: async (launch) => {
          launchCount += 1;
          return sparseAdapter.launch(launch);
        },
      }).run({
        command: options.command,
        args: sparseArgs,
        cwd: options.workingDirectory,
      }),
    );
    assert(launchCount === 0, "sparse argv reached adapter.launch");
  }
  await expectError("launch", () =>
    run(options, "normal", {
      ...request(options, "touch"),
      command: `missing-process-runtime-${Date.now()}`,
    }),
  );

  const marker = `${options.workingDirectory}/pre-abort-marker`;
  const controller = new AbortController();
  controller.abort();
  const preAbortError = await expectError("cancelled", () =>
    run(options, "normal", {
      ...request(options, "touch", { args: [options.fixturePath, "touch", marker] }),
      signal: controller.signal,
    }),
  );
  assert(preAbortError.output === null, "pre-abort error invented captured output");
  try {
    const { readFile } = await import("node:fs/promises");
    await readFile(marker);
    fail("pre-abort request created effects");
  } catch (error) {
    assert(
      (typeof error === "object" && error !== null && "code" in error ? error.code : undefined) ===
        "ENOENT",
      "pre-abort marker unexpectedly exists",
    );
  }

  const activeAbort = new AbortController();
  const activeRun = run(options, "normal", {
    ...request(options, "slow"),
    signal: activeAbort.signal,
    timeoutMs: 2_000,
  });
  setTimeout(() => activeAbort.abort(), 25);
  await expectError("cancelled", () => activeRun);

  await expectError("timeout", () =>
    run(options, "normal", {
      ...request(options, "slow"),
      timeoutMs: 25,
    }),
  );

  await expectError("launch", () => run(options, "setup-failure", request(options, "slow")));

  // Detects: rollback cleanup failure must win over setup failure and retain
  // the initiating setup error plus incomplete-custody fact.
  const setupCleanupFailure = await expectError("cleanup", () =>
    run(options, "setup-cleanup-failure", request(options, "slow")),
  );
  assert(setupCleanupFailure.incompleteCustody, "setup cleanup failure lost incomplete custody");
  assert(
    setupCleanupFailure.initiatingError instanceof Error &&
      setupCleanupFailure.initiatingError.message === "observer setup",
    `setup cleanup failure lost its initiating setup error: ${String(setupCleanupFailure.initiatingError)}`,
  );
  await expectError("launch", () => run(options, "pre-retain-failure", request(options, "slow")));

  const cleanupFailure = await expectError("cleanup", () =>
    run(options, "cleanup-failure", {
      ...request(options, "slow"),
      timeoutMs: 25,
    }),
  );
  assert(cleanupFailure.incompleteCustody, "cleanup failure did not retain incomplete custody");
  assert(
    cleanupFailure.facts.initiatingCause === "timeout",
    "cleanup failure lost timeout arbitration facts",
  );
  assert(
    isProcessRuntimeError(cleanupFailure.initiatingError) &&
      cleanupFailure.initiatingError.code === "timeout",
    "cleanup failure did not retain timeout as its initiating problem",
  );

  // Native test hooks must not wait for an exit event that already happened.
  const cleanupAfterExit = await expectError("cleanup", () =>
    run(
      options,
      "cleanup-failure",
      request(options, "exit", { args: [options.fixturePath, "exit", "0"] }),
    ),
  );
  assert(cleanupAfterExit.incompleteCustody, "failed post-exit cleanup claimed release");
  assert(
    cleanupAfterExit.facts.observedExit?.exitCode === 0,
    "failed post-exit cleanup lost the observed child exit",
  );

  // Detects: forced closure after the EOF deadline is cleanup failure and
  // retains close-requested, cause and incomplete-custody facts. A descendant
  // inheriting stdio is not a portable retained-pipe oracle:
  // Windows/libuv may honestly deliver EOF when the launched child exits.
  // This deterministic pair instead remains open past both cleanup bounds and
  // proves that an unclosed reader is never converted into success.
  {
    let closeRequested = false;
    const running: RunningProcess = {
      stdout: syntheticNeverEndingStream(),
      stderr: syntheticNeverEndingStream(),
      exited: Promise.resolve({ exitCode: 0, signal: null }),
      cleanup: async () => {},
      closeCapture: async () => {
        closeRequested = true;
        throw new Error("synthetic native close failed");
      },
    };
    const error = await expectSyntheticError("cleanup", () =>
      syntheticRun(running, {
        command: "synthetic",
        args: [],
        cwd: ".",
      }),
    );
    assert(closeRequested, "unclosed capture did not reach native close");
    assert(error.incompleteCustody, "unclosed capture claimed release");
    assert(error.output === null, "unsettled capture invented decoded output");
    assert(
      error.cause instanceof Error && error.cause.message === "synthetic native close failed",
      "unclosed capture lost the native close failure",
    );
  }

  await expectError("timeout", () =>
    run(options, "normal", {
      ...request(options, "late-overflow"),
      timeoutMs: 25,
    }),
  );
};
