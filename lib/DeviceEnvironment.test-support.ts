import * as ByteSize from "effect/ByteSize";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import {
  DEFAULT_DEVICE_SETTINGS,
  DeviceEnvironment,
  DeviceConfiguration,
  type DeviceSettings,
} from "./DeviceEnvironment.ts";

import { mockNetwork } from "./internal/Net.test-support.ts";

export const deviceDirectoryInfo: FileSystem.File.Info = {
  type: "Directory",
  mode: 0o700,
  dev: 1n,
  size: ByteSize.bytes(0),
  mtime: Option.none(),
  atime: Option.none(),
  birthtime: Option.none(),
  ino: Option.none(),
  nlink: Option.none(),
  uid: Option.none(),
  gid: Option.none(),
  rdev: Option.none(),
  blksize: Option.none(),
  blocks: Option.none(),
};

export const simulatedNetwork = mockNetwork();

export const layerSettings = (overrides: Partial<DeviceSettings> = {}) =>
  Layer.effect(
    DeviceEnvironment,
    Effect.gen(function* () {
      const changes = yield* PubSub.unbounded<DeviceSettings>();
      const { secretProviders, projectSettingsOverrides, ...initial } = DeviceConfiguration.make({
        ...DEFAULT_DEVICE_SETTINGS,
        ...overrides,
        secretProviders: {},
        projectSettingsOverrides: {},
      });
      let settings: DeviceSettings = initial;
      return {
        baseDir: "/device",
        stateDir: "/device/userdata",
        environmentIdPath: "/device/userdata/environment-id",
        getSettings: Effect.sync(() => settings),
        updateSettings: (patch) =>
          Effect.suspend(() => {
            const next = { ...settings, ...patch };
            if (
              settings.enableDeviceSupport === next.enableDeviceSupport &&
              settings.enableAgentDeviceAccess === next.enableAgentDeviceAccess &&
              settings.deviceOnboardingCompleted === next.deviceOnboardingCompleted
            )
              return Effect.void;
            settings = next;
            return PubSub.publish(changes, settings);
          }),
        subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
      };
    }),
  );

export const layerTest = (
  baseDirOrPrefix: string | { readonly prefix: string },
  overrides: Partial<DeviceSettings> = {},
) =>
  Layer.effect(
    DeviceEnvironment,
    Effect.gen(function* () {
      const settings = yield* DeviceEnvironment;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir =
        typeof baseDirOrPrefix === "string"
          ? baseDirOrPrefix
          : yield* fs.realPath(yield* fs.makeTempDirectoryScoped(baseDirOrPrefix));
      const stateDir = path.join(baseDir, "userdata");
      yield* fs.makeDirectory(stateDir, { recursive: true });
      return {
        ...settings,
        baseDir,
        stateDir,
        environmentIdPath: path.join(stateDir, "environment-id"),
      };
    }),
  ).pipe(Layer.provide(layerSettings(overrides)));
