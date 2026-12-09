import { bunRuntime } from "./bun-runtime.ts";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { readFileSync } from "node:fs";
import { packageIdentity } from "./release-policy.ts";

type Runtime = "node" | "bun";

const argument = (name: string): string | undefined => {
  const index = process.argv.indexOf(`--${name}`);
  return index < 0 ? undefined : process.argv[index + 1];
};

const runtimeArgument = argument("runtime");
const runtimes: Runtime[] =
  runtimeArgument === undefined ? ["node", "bun"] : [runtimeArgument === "bun" ? "bun" : "node"];
const metadata = packageIdentity(JSON.parse(readFileSync("package.json", "utf8")));
const archive = resolve(
  argument("archive") ?? `.worker-tmp/pack/node-or-bun-${metadata.version}.tgz`,
);

const runCommand = (
  command: string,
  args: readonly string[],
  cwd: string = process.cwd(),
  environment: Readonly<Record<string, string>> = {},
): void => {
  const result = spawnSync(command, [...args], {
    encoding: "utf8",
    cwd,
    env: {
      ...process.env,
      npm_config_cache: resolve(".worker-tmp/cache/npm"),
      npm_config_logs_dir: resolve(".worker-tmp/cache/npm-logs"),
      npm_config_update_notifier: "false",
      ...environment,
    },
  });
  if (result.status !== 0) {
    process.stderr.write(result.stderr);
    process.stdout.write(result.stdout);
    process.exit(result.status ?? 1);
  }
};

const npmArguments = (args: readonly string[]): [string, string[]] => {
  if (process.env.NPM_BIN) {
    return [process.env.NPM_BIN, [...args]];
  }
  if (process.env.npm_execpath) {
    return [process.execPath, [process.env.npm_execpath, ...args]];
  }
  return ["npm", [...args]];
};

const totalCaptureConsumer = `async function checkTotalCapture(executor: ProcessExecutor, command: string): Promise<void> {
  const request = (stderr: number) => ({
    command,
    args: ["-e", "process.stdout.write('a'.repeat(49152));process.stderr.write('b'.repeat(Number(process.argv[1])));", String(stderr)],
    cwd: process.cwd(),
    environment: { CONSUMER: "1" },
    maxCaptureBytesTotal: 65536,
  });
  const exact = await executor.run(request(16384));
  if (exact.stdout.length !== 49152 || exact.stderr.length !== 16384 || exact.exitCode !== 0) {
    throw new Error("installed consumer exact combined capture failed");
  }
  try {
    await executor.run(request(16385));
  } catch (error) {
    if (!isProcessRuntimeError(error) || error.code !== "output-limit" ||
        error.output === null || error.output.stdout.length + error.output.stderr.length !== 65536 ||
        error.facts.initiatingCause !== "capture" || !error.facts.outputBounded || error.incompleteCustody) {
      throw error;
    }
    return;
  }
  throw new Error("installed consumer allowed combined capture overflow");
}
`;

const qualify = async (runtime: Runtime): Promise<void> => {
  const directory = await mkdtemp(join(resolve("sandbox"), `TEST-installed-${runtime}-`));
  try {
    await writeFile(
      join(directory, "package.json"),
      `${JSON.stringify({ name: `test-consumer-${runtime}`, private: true, type: "module" }, null, 2)}\n`,
      "utf8",
    );
    const consumerSource =
      runtime === "node"
        ? `import { createProcessExecutor, isProcessRuntimeError, type ProcessExecutor } from "node-or-bun";
import { createNodeProcessAdapter } from "node-or-bun/node";
import { runProcessRuntimeConformance } from "node-or-bun/testing";
${totalCaptureConsumer}
if (typeof runProcessRuntimeConformance !== "function") {throw new Error("testing subpath is unavailable");}
const executor = createProcessExecutor(createNodeProcessAdapter());
const result = await executor.run({
  command: process.execPath,
  args: ["-e", "process.stdout.write('installed-node-ok')"],
  cwd: process.cwd(),
  environment: { CONSUMER: "1" },
});
if (result.stdout !== "installed-node-ok" || result.exitCode !== 0) {
  throw new Error("installed Node consumer execution failed");
}
await checkTotalCapture(executor, process.execPath);
`
        : `import { createProcessExecutor, isProcessRuntimeError, type ProcessExecutor } from "node-or-bun";
import { createBunProcessAdapter } from "node-or-bun/bun";
import { createNodeProcessAdapter } from "node-or-bun/node";
import { runProcessRuntimeConformance } from "node-or-bun/testing";
${totalCaptureConsumer}
if (typeof runProcessRuntimeConformance !== "function") {throw new Error("testing subpath is unavailable");}
const nativeExecutor = createProcessExecutor(createBunProcessAdapter());
const nodeExecutor = createProcessExecutor(createNodeProcessAdapter());
const native = await nativeExecutor.run({
  command: process.execPath,
  args: ["-e", "process.stdout.write('installed-bun-ok')"],
  cwd: process.cwd(),
  environment: { CONSUMER: "1" },
});
if (native.stdout !== "installed-bun-ok" || native.exitCode !== 0) {
  throw new Error("installed native Bun consumer execution failed");
}
const nodeInsideBun = await nodeExecutor.run({
  command: process.env.NODE_EXECUTABLE ?? "node",
  args: ["-e", "process.stdout.write('installed-node-under-bun-ok')"],
  cwd: process.cwd(),
  environment: { CONSUMER: "1" },
});
if (nodeInsideBun.stdout !== "installed-node-under-bun-ok" || nodeInsideBun.exitCode !== 0) {
  throw new Error("installed /node transport inside Bun failed");
}
await checkTotalCapture(nativeExecutor, process.execPath);
await checkTotalCapture(nodeExecutor, process.env.NODE_EXECUTABLE ?? "node");
`;
    await writeFile(join(directory, "consumer.ts"), consumerSource, "utf8");
    await writeFile(
      join(directory, "tsconfig.json"),
      `${JSON.stringify(
        {
          compilerOptions: {
            target: "ES2023",
            module: "NodeNext",
            moduleResolution: "NodeNext",
            strict: true,
            noEmit: true,
            types: runtime === "node" ? ["node"] : ["bun", "node"],
          },
          include: ["consumer.ts"],
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    if (runtime === "node") {
      const [command, args] = npmArguments([
        "install",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--no-package-lock",
        "--omit=dev",
        archive,
      ]);
      runCommand(command, args, directory);
    } else {
      const bun = bunRuntime();
      runCommand(
        bun,
        ["install", "--production", "--ignore-scripts", "--no-save", archive],
        directory,
      );
    }

    const toolchain = resolve("node_modules/stack-toolchain/dist/cli.js");
    runCommand(process.execPath, [toolchain, "compile", "--project", "tsconfig.json"], directory);
    if (runtime === "node") {
      runCommand(process.execPath, ["consumer.ts"], directory);
    } else {
      runCommand(bunRuntime(), ["consumer.ts"], directory, {
        NODE_EXECUTABLE: process.execPath,
      });
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

for (const runtime of runtimes) {
  await qualify(runtime);
}
process.stdout.write(`installed consumer qualification passed: ${runtimes.join(", ")}\n`);
