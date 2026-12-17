import * as HostProcess from "./internal/HostProcess.js";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

export const ensureDeviceDirectory = Effect.fn("DeviceDirectory.ensure")(function* (
  stateDir        ,
  directory        ,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.resolve(stateDir);
  const target = path.resolve(directory);
  const deviceRoot = path.join(root, "device");
  if (target !== deviceRoot && !target.startsWith(deviceRoot + path.sep))
    return yield* PlatformError.badArgument({
      module: "DeviceDirectory",
      method: "ensure",
      description: "Invalid device state path",
    });
  const platform = yield* HostProcess.Platform;
  let current = root;
  for (const part of path.relative(root, target).split(path.sep)) {
    current = path.join(current, part);
    yield* fs.makeDirectory(current, { recursive: true, mode: 0o700 });
    const info = yield* fs.lstat(current);
    if (info.type !== "Directory")
      return yield* PlatformError.badArgument({
        module: "DeviceDirectory",
        method: "ensure",
        description: "Expected a device state directory",
      });
    if (platform !== "win32" && (info.mode & 0o777) !== 0o700)
      yield* fs.chmod(current, 0o700);
  }
});
