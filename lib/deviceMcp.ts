#!/usr/bin/env node
import { NodeCrypto, NodeHttpClient, NodeServices } from "@effect/platform-node";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { DEFAULT_DEVICE_SETTINGS, DeviceConfiguration } from "./DeviceEnvironment.ts";
import { DeviceSecrets } from "./DeviceSecrets.ts";
import { EasDeviceHostConfigs, SimlockDeviceHostConfigs, SshDeviceHostConfigs } from "./schemas.ts";
import { DeviceConfigurationSource, devices, serveDevice } from "./DeviceServer.ts";

const defaults = {
  ...DEFAULT_DEVICE_SETTINGS,
  enableDeviceSupport: true,
  enableAgentDeviceAccess: true,
  deviceOnboardingCompleted: true,
  secretProviders: {},
  projectSettingsOverrides: {},
};
const readObject = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
);
const decodeConfiguration = Schema.decodeUnknownEffect(
  Schema.Struct({
    ...DeviceConfiguration.fields,
    deviceHosts: SshDeviceHostConfigs,
    easDeviceHosts: EasDeviceHostConfigs,
    simlockDeviceHosts: SimlockDeviceHostConfigs,
  }),
);
const usage = "Usage: device-mcp serve --base-dir <dir>";

class InlineSecretError extends Schema.TaggedError<InlineSecretError>()(
  "SettingsSecretUnresolvedError",
  { message: Schema.String },
) {}

export const inlineSecrets = Layer.succeed(DeviceSecrets, {
  require: (value) =>
    typeof value === "string"
      ? Effect.succeed(value)
      : Effect.fail(
          new InlineSecretError({
            message: `Cannot resolve provider ${value.provider}: device-mcp resolves only inline values.`,
          }),
        ),
});

interface ProcessInput {
  readonly argv: readonly string[];
  readonly cwd: () => string;
  readonly stderr: { readonly write: (message: string) => unknown };
}

type Signal = "SIGINT" | "SIGTERM";

interface MainProcess extends ProcessInput {
  readonly once: (signal: Signal, listener: () => void) => unknown;
  readonly off: (signal: Signal, listener: () => void) => unknown;
}

export const main = async (process: MainProcess): Promise<number> => {
  const fiber = Effect.runFork(
    serve(process).pipe(
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NodeHttpClient.layerNodeHttp),
      ),
    ),
  );
  const stop = () => Effect.runFork(Fiber.interrupt(fiber));
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const exit = await Effect.runPromise(Fiber.await(fiber));
  process.off("SIGINT", stop);
  process.off("SIGTERM", stop);
  if (Exit.isSuccess(exit) || Exit.hasInterrupts(exit)) return 0;
  const error = Cause.squash(exit.cause);
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  return 1;
};

export const serve = Effect.fn("device-mcp.serve")(function* (process: ProcessInput) {
  const [command, flag, directory, extra] = process.argv.slice(2);
  if (
    command !== "serve" ||
    flag !== "--base-dir" ||
    !directory?.trim() ||
    directory.startsWith("-") ||
    extra !== undefined
  ) {
    return yield* Effect.fail(new Error(usage));
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = path.resolve(process.cwd(), directory);
  const stateDir = path.join(baseDir, "userdata");
  const deviceDir = path.join(stateDir, "device");
  const configPath = path.join(deviceDir, "config.json");
  const readConfig = fs.readFileString(configPath).pipe(
    Effect.flatMap(readObject),
    Effect.flatMap((partial) =>
      decodeConfiguration({ ...defaults, ...partial }, { onExcessProperty: "error" }),
    ),
    Effect.catchIf(
      (cause) => "reason" in cause && cause.reason._tag === "NotFound",
      () => Effect.succeed(defaults),
    ),
    Effect.mapError(
      (cause) =>
        new Error(`Cannot read device configuration ${configPath}: ${cause.message}`, { cause }),
    ),
  );
  const source = Layer.effect(
    DeviceConfigurationSource,
    Effect.gen(function* () {
      const initial = yield* readConfig;
      const started = yield* Ref.make(false);
      return {
        read: Ref.getAndSet(started, true).pipe(
          Effect.flatMap((alreadyStarted) => {
            if (!alreadyStarted) return Effect.succeed(initial);
            return readConfig.pipe(
              Effect.catch((cause) =>
                Effect.sync(() => {
                  process.stderr.write(`${cause.message}\n`);
                  return undefined;
                }),
              ),
            );
          }),
        ),
        watch: Effect.succeed(
          fs.watch(deviceDir).pipe(
            Stream.filter((event) => path.basename(event.path) === "config.json"),
            Stream.as(undefined),
            Stream.catch((cause) =>
              Stream.fromEffect(
                Effect.sync(() => {
                  process.stderr.write(`Cannot watch ${configPath}: ${cause.message}\n`);
                }),
              ),
            ),
          ),
        ),
      };
    }),
  );
  yield* serveDevice(devices(inlineSecrets), {
    baseDir,
    stateDir,
    environmentIdPath: path.join(stateDir, "environment-id"),
    version: "device-mcp/0.1.0",
    accessOffReason: `Set enableDeviceSupport and enableAgentDeviceAccess to true in ${configPath}.`,
  }).pipe(Effect.provide(source), Effect.scoped);
});

if (import.meta.main) process.exitCode = await main(process);
