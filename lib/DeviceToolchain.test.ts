import { deviceRuntime } from "./internal/HostProcess.test-support.ts";
import * as PlatformError from "effect/PlatformError";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as HostProcess from "./internal/HostProcess.ts";
import * as ProcessRunner from "./internal/processRunner.ts";
import {
  ensureAgentDevice,
  AGENT_DEVICE_VERSION,
  deviceToolVersions,
  DEVICE_HUB_VERSION,
  ensureDeviceHub,
  isDeviceHubInstalled,
} from "./DeviceToolchain.ts";

it.effect("failed installation cleans staging and exposes only a safe failure message", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-device-install-" });
    const result = {
      code: ChildProcessSpawner.ExitCode(1),
      stdout: "",
      stderr: "registry rejected https://private:credential@example.test/package",
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutInvalidUtf8: false,
      stderrInvalidUtf8: false,
    };
    const error = yield* ensureDeviceHub(baseDir).pipe(
      Effect.provideService(ProcessRunner.ProcessRunner, {
        run: () => Effect.succeed(result),
      }),
      Effect.flip,
    );
    expect(error.message).toBe(
      "Installing expo-device-hub failed while running npm install (exit code 1).",
    );
    expect(error.cause).toBe(result);
    expect(yield* isDeviceHubInstalled(baseDir)).toBe(false);
    expect(yield* fs.readDirectory(path.join(baseDir, "tools", "expo-device-hub"))).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(deviceRuntime)),
);

it.effect("inventory reports only completed versions without installing the required version", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const base = yield* fs.makeTempDirectoryScoped();
    for (const [version, sentinel] of [
      ["0.9.0", "0.9.0"],
      [DEVICE_HUB_VERSION, "wrong"],
      [".staging-123", ".staging-123"],
    ]) {
      const dir = path.join(base, "tools", "expo-device-hub", version!);
      yield* fs.makeDirectory(path.join(dir, "node_modules/expo-device-hub/dist/server"), {
        recursive: true,
      });
      yield* fs.writeFileString(
        path.join(dir, "node_modules/expo-device-hub/dist/server/cli.mjs"),
        "",
      );
      yield* fs.writeFileString(path.join(dir, ".install-complete"), sentinel!);
    }
    const tools = yield* deviceToolVersions(base);
    expect(tools?.hub).toEqual({
      requiredVersion: DEVICE_HUB_VERSION,
      installedVersions: ["0.9.0"],
      runningVersion: null,
    });
    expect(tools?.agent.installedVersions).toEqual([]);
    expect(yield* isDeviceHubInstalled(base)).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(deviceRuntime)),
);

it.effect("unreadable inventory stays unknown instead of reporting no installs", () =>
  Effect.gen(function* () {
    const tools = yield* deviceToolVersions("/unreadable");
    expect(tools).toBeUndefined();
  }).pipe(
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({
        readDirectory: () =>
          Effect.fail(
            PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "readDirectory",
              description: "denied",
            }),
          ),
      }),
    ),
    Effect.provide(deviceRuntime),
  ),
);

it.effect.each([AGENT_DEVICE_VERSION, "0.0.0-g123"])("ensureAgentDevice: validates the global mise package at version %s", (version) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const installDir = yield* fs.makeTempDirectoryScoped();
    const entryPath = path.join(installDir, "bin", "agent-device.mjs");
    yield* fs.makeDirectory(path.dirname(entryPath));
    yield* fs.writeFileString(entryPath, "");
    yield* fs.writeFileString(path.join(installDir, "package.json"), JSON.stringify({ version }));
    const lookup = ensureAgentDevice().pipe(Effect.provideService(ProcessRunner.ProcessRunner, {
      run: ({command, args, cwd, env, extendEnv}) => {
        expect({command, args, cwd, env, extendEnv}).toEqual({command: "mise", args: ["which", "agent-device.mjs"], cwd: "/home/test", env: {MISE_OFFLINE: "1", PATH: "/bin"}, extendEnv: false});
        return Effect.succeed({ code: ChildProcessSpawner.ExitCode(0), stdout: entryPath + "\n", stderr: "", timedOut: false, stdoutTruncated: false, stderrTruncated: false, stdoutInvalidUtf8: false, stderrInvalidUtf8: false });
      },
    }), Effect.provideService(HostProcess.HomeDirectory, "/home/test"), Effect.provideService(HostProcess.WorkingDirectory, "/unrelated"), Effect.provideService(HostProcess.Environment, {PATH: "/bin", MISE_CONFIG_FILE: "/bogus", MISE_CONFIG_DIR: "/bogus", MISE_OVERRIDE_CONFIG_FILENAMES: "bogus", MISE_ENV: "bogus", MISE_GLOBAL_CONFIG_FILE: "/bogus", MISE_OFFLINE: "0"}));
    expect(yield* lookup).toEqual({ entryPath: yield* fs.realPath(entryPath), installDir: yield* fs.realPath(installDir), version });
  }).pipe(Effect.scoped, Effect.provide(deviceRuntime)),
);

it.effect("ensureAgentDevice: uses the installed mise location when PATH cannot spawn it", () =>
  Effect.gen(function* () {
    const calls: string[] = [];
    const error = yield* ensureAgentDevice().pipe(
      Effect.provideService(HostProcess.HomeDirectory, "/home/test"),
      Effect.provideService(ProcessRunner.ProcessRunner, {
        run: ({ command, args }) => {
          calls.push(command);
          return command === "mise"
            ? Effect.fail(new ProcessRunner.ProcessSpawnError({command, argumentCount:args.length, cause: PlatformError.systemError({_tag:"NotFound", module:"ChildProcess", method:"spawn", description:"not found"})}))
            : Effect.succeed({ code: ChildProcessSpawner.ExitCode(1), stdout: "", stderr: "missing", timedOut: false, stdoutTruncated: false, stderrTruncated: false, stdoutInvalidUtf8: false, stderrInvalidUtf8: false });
        },
      }), Effect.flip,
    );
    expect(calls).toEqual(["mise", "/home/test/.local/bin/mise"]);
    expect(error.message).toBe("Install agent-device with mise: run `mise install`");
  }).pipe(Effect.provide(deviceRuntime)),
);

it.effect("ensureAgentDevice: gives the mise install command when lookup fails", () =>
  Effect.gen(function* () {
    const error = yield* ensureAgentDevice().pipe(Effect.provideService(ProcessRunner.ProcessRunner, {
      run: () => Effect.succeed({ code: ChildProcessSpawner.ExitCode(1), stdout: "/ignored", stderr: "missing", timedOut: false, stdoutTruncated: false, stderrTruncated: false, stdoutInvalidUtf8: false, stderrInvalidUtf8: false }),
    }), Effect.flip);
    expect(error.message).toBe("Install agent-device with mise: run `mise install`");
  }).pipe(Effect.provide(deviceRuntime)),
);
