import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { layerSettings } from "./DeviceEnvironment.test-support.ts";
import { DeviceEnvironment } from "./DeviceEnvironment.ts";

it.effect("DeviceEnvironment: publishes only changed settings to each subscriber", () =>
  Effect.gen(function* () {
    const env = yield* DeviceEnvironment;
    const first = yield* env.subscribeChanges;
    const second = yield* env.subscribeChanges;
    const initial = yield* env.getSettings;
    yield* env.updateSettings({ enableDeviceSupport: true });
    yield* env.updateSettings({ enableDeviceSupport: true });
    yield* env.updateSettings({ deviceOnboardingCompleted: true });
    const enabled = { ...initial, enableDeviceSupport: true };
    const completed = { ...enabled, deviceOnboardingCompleted: true };
    expect(yield* env.getSettings).toEqual(completed);
    for (const changes of [first, second]) {
      expect(yield* Stream.runCollect(Stream.take(changes, 2))).toEqual([enabled, completed]);
    }
  }).pipe(Effect.scoped, Effect.provide(layerSettings({ enableAgentDeviceAccess: true }))),
);

it.effect("DeviceEnvironment: rejects duplicate host IDs", () =>
  Effect.gen(function* () {
    const host = { kind: "ssh", id: "mini", target: "mini.test", label: "Mini" } as const;
    const result = yield* Effect.exit(
      Effect.provide(DeviceEnvironment, layerSettings({ deviceHosts: [host, host] })),
    );
    expect(result._tag).toBe("Failure");
  }),
);
