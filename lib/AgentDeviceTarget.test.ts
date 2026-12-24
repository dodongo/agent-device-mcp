import * as Exit from "effect/Exit";
import * as PlatformError from "effect/PlatformError";
import { agentDeviceConfigPath, writeAgentDeviceConfig } from "./AgentDeviceTarget.ts";
import { deviceRuntime } from "./internal/HostProcess.test-support.ts";
import * as HostProcess from "./internal/HostProcess.ts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import {
  agentDeviceCloseOutcome,
  bindAgentDeviceLauncher,
  ensureAgentDeviceShim,
  pruneAgentDeviceLaunchers,
} from "./AgentDeviceShim.ts";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const simulate = async ([file, ...args]: [string, ...string[]]) => {
  let stderr = "";
  let stdout: string | undefined;
  const context = createContext({
    process: Object.assign(new EventEmitter(), {
      argv: ["node", file, ...args],
      env: {},
      exit: () => { throw new Error(stderr); },
    }),
    console: { error: (message: string) => { stderr = message; } },
    URL,
  });
  const launcher = new SourceTextModule(readFileSync(file, "utf8"), { context });
  await launcher.link((specifier) => {
    const modules: Record<string, Record<string, unknown>> = {
      "node:child_process": {
        spawn: (_node: string, [, ...command]: string[]) => {
          stdout = JSON.stringify(command);
          return Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
        },
      },
      "node:fs": { existsSync, readFileSync: () => "{}" },
      "node:net": { connect: () => { throw new Error("Unexpected connection"); } },
    };
    const exports = modules[specifier];
    if (!exports) throw new Error(`Unexpected launcher dependency: ${specifier}`);
    return new SyntheticModule(Object.keys(exports), function () {
      for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
    }, { context });
  });
  await launcher.evaluate();
  if (stdout === undefined) throw new Error("Launcher did not start agent-device");
  return { stdout };
};

describe("host-bound agent commands", () => {
  it.effect("binds one device's flags into its launcher and leaves help alone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-device-bound-" });
      const entryPath = path.join(dir, "cli.mjs");
      yield* fs.writeFileString(entryPath, "");
      const target = [
        "--platform",
        "ios",
        "--udid",
        "UDID-1",
        "--config",
        "/h.json",
        "--session",
        "t3-a",
      ];
      const command = yield* bindAgentDeviceLauncher({
        entryPath,
        stateDir: dir,
        session: "t3-a",
        targetArgs: target,
      });
      const shared = yield* ensureAgentDeviceShim({ entryPath, stateDir: dir });
      const launch = (launcher: string, args: ReadonlyArray<string>) =>
        simulate([path.join(launcher, "agent-device-launcher.mjs"), ...args]).then(
          (result) => JSON.parse(result.stdout),
        );
      const bound = path.dirname(command);
      expect(yield* Effect.promise(() => launch(bound, ["snapshot", "-i"]))).toEqual([
        "snapshot",
        "-i",
        ...target,
      ]);
      // A flag the agent passes itself wins over the bound one.
      expect(yield* Effect.promise(() => launch(bound, ["open", "--session", "mine"]))).toEqual([
        "open",
        "--session",
        "mine",
        "--platform",
        "ios",
        "--udid",
        "UDID-1",
        "--config",
        "/h.json",
      ]);
      expect(yield* Effect.promise(() => launch(bound, ["snapshot", "--session=mine"]))).toEqual([
        "snapshot",
        "--session=mine",
        "--platform",
        "ios",
        "--udid",
        "UDID-1",
        "--config",
        "/h.json",
      ]);
      // After `--` everything is text: no help, no overrides, and bound flags go before it.
      for (const text of [["--help"], ["literal text", "--session", "mine"]]) {
        expect(yield* Effect.promise(() => launch(bound, ["fill", "@e5", "--", ...text]))).toEqual([
          "fill",
          "@e5",
          ...target,
          "--",
          ...text,
        ]);
      }
      expect(
        yield* Effect.promise(() =>
          launch(shared, ["snapshot", "--config=/h.json", "--session=t3-a"]),
        ),
      ).toEqual(["snapshot", "--config=/h.json", "--session=t3-a"]);
      yield* Effect.promise(() =>
        expect(
          launch(shared, ["fill", "@e5", "--", "--config", "/h.json", "--session", "t3-a"]),
        ).rejects.toThrow("Call device_open first"),
      );
      for (const args of [["help", "gesture"], ["open", "--help"], ["record", "-h"], []]) {
        expect(yield* Effect.promise(() => launch(bound, args))).toEqual(args);
        expect(yield* Effect.promise(() => launch(shared, args))).toEqual(args);
      }
      yield* fs.remove(entryPath);
      yield* Effect.promise(() =>
        expect(launch(bound, ["snapshot"])).rejects.toThrow("Call device_open again"),
      );
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.IsExecutable, false),
      Effect.provide(deviceRuntime),
    ),
  );

  it.effect.each([
    { platform: "ios", selector: "--udid", id: "UDID-1" },
    { platform: "android", selector: "--serial", id: "emulator-5554" },
  ])("bindAgentDeviceLauncher: forwards only supported flags for $platform", ({ platform, selector, id }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-device-target-flags-" });
      const entryPath = path.join(dir, "cli.mjs");
      yield* fs.writeFileString(entryPath, "");
      const session = ["--config", path.join(dir, "host.json"), "--session", "t3-a"];
      const target = ["--platform", platform, selector, id, ...session];
      const command = yield* bindAgentDeviceLauncher({ entryPath, stateDir: dir, session: "t3-a", targetArgs: target });
      const cases = [
        { args: ["--json", "cdp", "target", "list"], flags: [] },
        { args: ["connection", "status"], flags: session },
        { args: ["takeover", "status"], flags: session },
        { args: ["--json", "help", "workflow"], flags: [] },
        { args: ["--json", "--version"], flags: [] },
        { args: ["-V"], flags: [] },
        { args: ["--screen-mask", "auth", "screenshot"], flags: target },
        { args: ["--capture-backend", "daemon", "screenshot"], flags: target },
        { args: ["open", "com.example.app", "--foreground"], flags: target },
        { args: ["wait", "text", "Done"], flags: target },
      ];
      const launcher = path.join(path.dirname(command), "agent-device-launcher.mjs");
      const results = yield* Effect.forEach(cases, ({ args }) =>
        Effect.promise(() => simulate([launcher, ...args]).then(({ stdout }) => stdout.trim())),
        { concurrency: 2 },
      );
      expect(results).toEqual(cases.map(({ args, flags }) => JSON.stringify([...args, ...flags])));
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.IsExecutable, false),
      Effect.provide(deviceRuntime),
    ),
  );

  it.effect("writes a Windows command that forwards arguments to its session launcher", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "windows device-" });
      const command = yield* bindAgentDeviceLauncher({
        stateDir,
        session: "t3-android",
        targetArgs: ["--serial", "emulator-5554"],
        entryPath: path.join(stateDir, "cli.mjs"),
      });
      expect(path.basename(command)).toBe("agent-device.cmd");
      const launcher = path.join(path.dirname(command), "agent-device-launcher.mjs");
      const script = yield* fs.readFileString(command);
      expect(script).toContain('"' + launcher + '" %*');
      expect(yield* fs.readFileString(launcher)).toContain('["--serial","emulator-5554"]');
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(HostProcess.IsExecutable, false),
      Effect.provide(deviceRuntime),
    ),
  );

  it.effect("passes each command only the bound flags agent-device accepts for it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-device-commands-" });
      const entryPath = path.join(dir, "cli.mjs");
      yield* fs.writeFileString(entryPath, "");
      const command = yield* bindAgentDeviceLauncher({
        entryPath,
        stateDir: dir,
        session: "t3-a",
        targetArgs: [
          "--platform",
          "ios",
          "--udid",
          "UDID-1",
          "--config",
          "/h.json",
          "--session",
          "t3-a",
        ],
      });
      const launch = (args: ReadonlyArray<string>) =>
        simulate([
          path.join(path.dirname(command), "agent-device-launcher.mjs"),
          ...args,
        ]).then((result) => JSON.parse(result.stdout));
      const cdp = ["cdp", "target", "list", "--url", "http://127.0.0.1:8081"];
      expect(yield* Effect.promise(() => launch(cdp))).toEqual(cdp);
      expect(yield* Effect.promise(() => launch(["connection"]))).toEqual([
        "connection",
        "--config",
        "/h.json",
        "--session",
        "t3-a",
      ]);
      // The command is found past leading flags and their values, in either form.
      for (const config of [["--config", "/o.json"], ["--config=/o.json"]]) {
        expect(yield* Effect.promise(() => launch([...config, "connection"]))).toEqual([
          ...config,
          "connection",
          "--session",
          "t3-a",
        ]);
        // device status reads claims on the machine it runs on, which is not the device's host.
        yield* Effect.promise(() =>
          expect(launch([...config, "device", "status"])).rejects.toThrow(
            "`device status` reads this machine's device claims, not those on the device's host",
          ),
        );
      }
      expect(yield* Effect.promise(() => launch(["--json", ...cdp]))).toEqual(["--json", ...cdp]);
      for (const managed of [
        ["--app-url", "https://example.test/app", "auth", "status"],
        ["--form", "key=value", "connect"],
        ["--max-minutes", "1", "disconnect"],
        ["--max-usd", "1", "daemon", "stop"],
        ["--needs", "ios", "connect"],
        ["--reason", "test", "connect"],
        ["--screen-mask", "mask", "connect"],
        ["--ttl-ms", "1000", "connect"],
        ["--vendor", "test", "connect"],
        ["connect"],
        ["disconnect"],
        ["auth", "status"],
        ["daemon", "stop"],
        ["--config", "/o.json", "auth", "status"],
        ["--", "connect"],
      ]) {
        yield* Effect.promise(() =>
          expect(launch(managed)).rejects.toThrow(
            `T3 Code manages this command's connection to the device, so \`${managed.find((arg) => ["connect", "disconnect", "auth", "daemon"].includes(arg))}\` is not available through it.`,
          ),
        );
      }
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.IsExecutable, false),
      Effect.provide(deviceRuntime),
    ),
  );

  it("tells a released session from a close that failed or timed out", () => {
    const result = (code: number | null, stderr = "", timedOut = false) => ({
      stdout: "",
      stderr,
      code,
      timedOut,
    });
    expect(agentDeviceCloseOutcome(result(0))).toBe("closed");
    // A session that never ran `open` has nothing to release.
    expect(
      agentDeviceCloseOutcome(
        result(1, "Error (SESSION_NOT_FOUND): No active session. Run open first."),
      ),
    ).toBe("no-session");
    expect(
      agentDeviceCloseOutcome(result(1, "Error (COMMAND_FAILED): Remote daemon is unavailable")),
    ).toBe("failed");
    expect(agentDeviceCloseOutcome(result(null, "", true))).toBe("timed-out");
  });

  it.effect("prunes the launchers of ended sessions and keeps the shared one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-device-prune-" });
      const entryPath = path.join(stateDir, "cli.mjs");
      const shared = yield* ensureAgentDeviceShim({ entryPath, stateDir });
      const bind = (session: string) =>
        bindAgentDeviceLauncher({ entryPath, stateDir, session, targetArgs: [] });
      const kept = yield* bind("t3-open");
      const ended = yield* bind("t3-closed");
      yield* pruneAgentDeviceLaunchers({ stateDir, live: new Set(["t3-open"]) });
      expect(yield* fs.exists(kept)).toBe(true);
      expect(yield* fs.exists(path.dirname(ended))).toBe(false);
      expect(yield* fs.exists(shared)).toBe(true);
      yield* pruneAgentDeviceLaunchers({ stateDir, live: new Set() });
      expect(yield* fs.readDirectory(path.join(stateDir, "device", "targets"))).toEqual([]);
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.IsExecutable, false),
      Effect.provide(deviceRuntime),
    ),
  );

  it.effect("leaves no temporary directory behind after a write or a failed rename", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-device-config-cleanup-" });
      const file = yield* agentDeviceConfigPath(stateDir, "mini", path);
      const entries = fs.readDirectory(path.dirname(file));
      const endpoint = (port: number) => ({ baseUrl: `http://127.0.0.1:${port}`, token: "t" });
      yield* writeAgentDeviceConfig(stateDir, file, endpoint(1001));
      yield* writeAgentDeviceConfig(stateDir, file, endpoint(1002));
      expect(yield* entries).toEqual([path.basename(file)]);
      if (HostProcess.Platform.defaultValue() !== "win32")
        expect((yield* fs.stat(file)).mode & 0o777).toBe(0o600);
      const failed = yield* writeAgentDeviceConfig(stateDir, file, endpoint(1003)).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          rename: () =>
            Effect.fail(PlatformError.badArgument({ module: "FileSystem", method: "rename" })),
        }),
        Effect.exit,
      );
      expect(Exit.isFailure(failed)).toBe(true);
      expect(yield* entries).toEqual([path.basename(file)]);
    }).pipe(Effect.scoped, Effect.provide(deviceRuntime)),
  );
});
