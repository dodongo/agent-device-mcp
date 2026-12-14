                                                       
// npm exposes entry files before extraction completes; their presence does not prove a usable tree.
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as HostProcess from "./internal/HostProcess.js";
import * as ProcessRunner from "./internal/processRunner.js";
import DEVICE_TOOL_VERSIONS from "./deviceToolVersions.json" with { type: "json" };

const DEVICE_HUB_PACKAGE = "expo-device-hub";
export const DEVICE_HUB_VERSION = DEVICE_TOOL_VERSIONS[DEVICE_HUB_PACKAGE];
const AGENT_DEVICE_PACKAGE = "agent-device";
export const AGENT_DEVICE_VERSION = Schema.decodeUnknownSync(
  Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+\+dg\.g[a-f0-9]{12}$/)),
)(DEVICE_TOOL_VERSIONS[AGENT_DEVICE_PACKAGE]);
/** A tool install directory's version: SemVer with optional prerelease and build metadata. */
export const TOOL_VERSION_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?$/;

const INSTALL_TIMEOUT = Duration.minutes(10);
const installLock = Semaphore.makeUnsafe(1);

                                  
                              
                             
                                
 

export class DeviceToolchainInstallError extends Schema.TaggedError                             ()(
  "DeviceToolchainInstallError",
  {
    tool: Schema.String,
    step: Schema.String,
    exitCode: Schema.optional(Schema.Number),
    reason: Schema.optional(Schema.Literals(["npm_not_found", "mise_agent_device_missing"])),
    cause: Schema.optional(Schema.Defect()),
  },
) {
           get message()         {
    if (this.reason === "npm_not_found")
      return "Device support needs npm, which is not on the T3 server's PATH. Install npm (it comes with Node.js from nodejs.org), restart T3 Code, then retry.";
    if (this.reason === "mise_agent_device_missing")
      return "Install agent-device with mise: run `mise install`";
    const suffix = this.exitCode === undefined ? "" : ` (exit code ${this.exitCode})`;
    return `Installing ${this.tool} failed while ${this.step}${suffix}.`;
  }
}

                    
                        
                           
                                        
 

const HUB_SPEC           = {
  name: DEVICE_HUB_PACKAGE,
  version: DEVICE_HUB_VERSION,
  entry: ["dist", "server", "cli.mjs"],
};

const toolPaths = (path           , baseDir        , spec          )                  => {
  const installDir = path.join(baseDir, "tools", spec.name, spec.version);
  return {
    installDir,
    entryPath: path.join(installDir, "node_modules", spec.name, ...spec.entry),
    sentinelPath: path.join(installDir, ".install-complete"),
  };
};

export const agentDeviceStateDir = (path           , stateDir        )         =>
  path.join(stateDir, "device", "agent-device");

const isInstalled = Effect.fn("DeviceToolchain.isInstalled")(function* (
  fs                       ,
  paths                 ,
  version        ,
) {
  const [entryExists, sentinel] = yield* Effect.all([
    fs.exists(paths.entryPath),
    fs.readFileString(paths.sentinelPath).pipe(Effect.option),
  ]).pipe(Effect.orElseSucceed(() => [false, Option.none        ()]         ));
  return entryExists && Option.isSome(sentinel) && sentinel.value.trim() === version;
});

const isCommandNotFound = (error                               ) =>
  error._tag === "ProcessSpawnError" &&
  error.cause instanceof PlatformError.PlatformError &&
  error.cause.reason._tag === "NotFound";

const installTool = Effect.fn("DeviceToolchain.installTool")(function* (
  spec          ,
  paths                 ,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const fail = (step        ) => (cause         ) =>
    new DeviceToolchainInstallError({ tool: spec.name, step, cause });

  if (yield* isInstalled(fs, paths, spec.version)) return paths;

  const parentDir = path.dirname(paths.installDir);
  yield* fs
    .remove(paths.installDir, { recursive: true, force: true })
    .pipe(Effect.mapError(fail("removing an incomplete install")));
  yield* fs
    .makeDirectory(parentDir, { recursive: true })
    .pipe(Effect.mapError(fail("preparing the install directory")));
  const stagingDir = yield* fs
    .makeTempDirectory({ directory: parentDir, prefix: ".staging-" })
    .pipe(Effect.mapError(fail("preparing the install directory")));

  return yield* Effect.gen(function* () {
    const installArgs = [
      "install",
      "--prefix",
      stagingDir,
      "--no-fund",
      "--no-audit",
      `${spec.name}@${spec.version}`,
    ];
    const result = yield* runner
      .run({ command: "npm", args: installArgs, timeout: INSTALL_TIMEOUT })
      .pipe(
        Effect.catchTags({
          ProcessSpawnError: (error) =>
            isCommandNotFound(error)
              ? runner.run({
                  command: "pnpm",
                  args: ["--package=npm@11", "dlx", "npm", ...installArgs],
                  timeout: INSTALL_TIMEOUT,
                })
              : Effect.fail(error),
        }),
        Effect.mapError((cause) =>
          isCommandNotFound(cause)
            ? new DeviceToolchainInstallError({
                tool: spec.name,
                step: "running npm install",
                reason: "npm_not_found",
                cause,
              })
            : fail("running npm install")(cause),
        ),
      );
    if (result.code !== 0) {
      return yield* new DeviceToolchainInstallError({
        tool: spec.name,
        step: "running npm install",
        exitCode: Number(result.code),
        cause: result,
      });
    }
    const stagedEntry = path.join(stagingDir, "node_modules", spec.name, ...spec.entry);
    if (!(yield* fs.exists(stagedEntry).pipe(Effect.orElseSucceed(() => false)))) {
      return yield* new DeviceToolchainInstallError({
        tool: spec.name,
        step: "verifying the installed entry point",
      });
    }
    yield* fs
      .writeFileString(path.join(stagingDir, ".install-complete"), `${spec.version}\n`)
      .pipe(Effect.mapError(fail("recording the completed install")));
    yield* fs
      .rename(stagingDir, paths.installDir)
      .pipe(
        Effect.catch((cause) =>
          isInstalled(fs, paths, spec.version).pipe(
            Effect.flatMap((published) =>
              published ? Effect.void : Effect.fail(fail("publishing the install")(cause)),
            ),
          ),
        ),
      );
    return paths;
  }).pipe(
    Effect.ensuring(fs.remove(stagingDir, { recursive: true, force: true }).pipe(Effect.ignore)),
  );
});

export const ensureDeviceHub = Effect.fn("DeviceToolchain.ensureDeviceHub")(function* (baseDir        ) {
  const path = yield* Path.Path;
  return yield* installLock.withPermit(installTool(HUB_SPEC, toolPaths(path, baseDir, HUB_SPEC)));
});

export const ensureAgentDevice = Effect.fn("DeviceToolchain.ensureAgentDevice")(function* () {
  const runner = yield* ProcessRunner.ProcessRunner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const fail = (cause         ) =>
    new DeviceToolchainInstallError({
      tool: AGENT_DEVICE_PACKAGE,
      step: "resolving the mise installation",
      reason: "mise_agent_device_missing",
      cause,
    });
  const cwd = yield* HostProcess.HomeDirectory;
  const env                    = { ...(yield* HostProcess.Environment), MISE_OFFLINE: "1" };
  for (const key of [
    "MISE_CONFIG_FILE",
    "MISE_CONFIG_DIR",
    "MISE_OVERRIDE_CONFIG_FILENAMES",
    "MISE_ENV",
    "MISE_GLOBAL_CONFIG_FILE",
  ]) delete env[key];
  const lookup = (command        ) =>
    runner.run({ command, args: ["which", "agent-device.mjs"], cwd, env, extendEnv: false });
  const result = yield* lookup("mise").pipe(
    Effect.catchIf(isCommandNotFound, () => lookup(path.join(cwd, ".local", "bin", "mise"))),
    Effect.mapError(fail),
  );
  const entry = result.stdout.trim();
  if (result.code !== 0 || !path.isAbsolute(entry)) return yield* fail(result);
  const entryPath = yield* fs.realPath(entry).pipe(Effect.mapError(fail));
  const installDir = path.dirname(path.dirname(entryPath));
  const { version } = yield* fs.readFileString(path.join(installDir, "package.json")).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({
      version: Schema.String.check(Schema.isPattern(TOOL_VERSION_PATTERN)),
    })))),
    Effect.mapError(fail),
  );
  return { entryPath, installDir, version };
});


export const isDeviceHubInstalled = Effect.fn("DeviceToolchain.isDeviceHubInstalled")(function* (baseDir        ) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* isInstalled(fs, toolPaths(path, baseDir, HUB_SPEC), DEVICE_HUB_VERSION);
});

export const deviceToolVersions = Effect.fn("DeviceToolchain.versions")(function* (
  baseDir        ,
  running                                   = {},
  installedAgentVersion         ,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const inspect = Effect.fn("DeviceToolchain.inspect")(function* (spec          ) {
    const directory = path.join(baseDir, "tools", spec.name);
    const names = yield* fs.readDirectory(directory).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed([]),
      ),
    );
    const versions = yield* Effect.filter(names, (version) =>
      TOOL_VERSION_PATTERN.test(version)
        ? Effect.gen(function* () {
            const paths = toolPaths(path, baseDir, { ...spec, version });
            const sentinel = yield* fs.readFileString(paths.sentinelPath).pipe(
              Effect.catchIf(
                (error) => error.reason._tag === "NotFound",
                () => Effect.succeed(null),
              ),
            );
            return sentinel?.trim() === version && (yield* fs.exists(paths.entryPath));
          })
        : Effect.succeed(false),
    );
    return {
      requiredVersion: spec.version,
      installedVersions: versions.sort(),
      runningVersion: (spec.name === DEVICE_HUB_PACKAGE ? running.hub : running.agent) ?? null,
    };
  });
  return yield* Effect.gen(function* () {
    return {
      hub: yield* inspect(HUB_SPEC),
      agent: {
        requiredVersion: installedAgentVersion ?? AGENT_DEVICE_VERSION,
        installedVersions: installedAgentVersion === undefined ? [] : [installedAgentVersion],
        runningVersion: running.agent ?? null,
      },
    }                             ;
  }).pipe(Effect.orElseSucceed(() => undefined));
});
