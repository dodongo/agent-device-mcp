import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ensureDeviceDirectory } from "./DeviceDirectory.ts";
import { mockDeviceRuntime } from "./internal/HostProcess.test-support.ts";

it.effect("ensureDeviceDirectory: repairs the server ownership directory itself", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const state = yield* fs.makeTempDirectoryScoped();
    const root = path.join(state, "device");
    yield* fs.makeDirectory(root, { mode: 0o755 });
    yield* ensureDeviceDirectory(state, root);
    expect((yield* fs.stat(root)).mode & 0o777).toBe(0o700);
  }).pipe(Effect.provide(mockDeviceRuntime())),
);

it.effect("ensureDeviceDirectory: rejects paths outside the device subtree", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const state = yield* fs.makeTempDirectoryScoped();
    const outside = path.join(state, "not-device");
    expect(yield* ensureDeviceDirectory(state, `${state}/device/../not-device`).pipe(Effect.result))
      .toMatchObject({ _tag: "Failure" });
    expect(yield* fs.exists(outside)).toBe(false);
  }).pipe(Effect.provide(mockDeviceRuntime())),
);

it.effect("ensureDeviceDirectory: rejects directory links on Windows", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const state = yield* fs.makeTempDirectoryScoped();
    const outside = path.join(state, "outside");
    yield* fs.makeDirectory(outside);
    yield* fs.symlink(outside, path.join(state, "device"));
    expect(yield* ensureDeviceDirectory(state, path.join(state, "device", "token")).pipe(Effect.result))
      .toMatchObject({ _tag: "Failure" });
    expect(yield* fs.readDirectory(outside)).toEqual([]);
  }).pipe(Effect.provide(mockDeviceRuntime({ platform: "win32" }))),
);

it.effect("ensureDeviceDirectory: creates Windows paths without POSIX chmod", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const state = yield* fs.makeTempDirectoryScoped();
    const root = path.join(state, "device");
    const nested = path.join(root, "tokens");
    yield* fs.makeDirectory(root, { mode: 0o755 });
    const before = (yield* fs.stat(root)).mode;
    yield* ensureDeviceDirectory(state, nested);
    expect((yield* fs.stat(root)).mode).toBe(before);
    expect((yield* fs.stat(nested)).type).toBe("Directory");
  }).pipe(Effect.provide(mockDeviceRuntime({ platform: "win32" }))),
);
