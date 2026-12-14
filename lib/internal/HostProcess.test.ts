import { expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Random from "effect/Random";
import * as HostProcess from "./HostProcess.ts";
import { deviceRuntime, mockDeviceRuntime, nodePath } from "./HostProcess.test-support.ts";

it.effect(
  "HostProcess: uses isolated host identity and deterministic fresh UUID and random sequences",
  () =>
    Effect.gen(function* () {
      for (const layer of [deviceRuntime, mockDeviceRuntime()]) {
        yield* Effect.gen(function* () {
          expect(yield* HostProcess.Platform).toBe("darwin");
          expect(yield* HostProcess.ExecutablePath).toBe(nodePath);
          expect(yield* HostProcess.WorkingDirectory).toBe("/workspace");
          expect(yield* HostProcess.HomeDirectory).toBe("/Users/device");
          expect(yield* HostProcess.ProcessId).toBe(42);
          expect(yield* HostProcess.UserId).toBe(501);
          expect(yield* HostProcess.IsExecutable).toBe(false);
          const env = yield* HostProcess.Environment;
          expect(env).toEqual({ HOME: "/Users/device", PATH: "/usr/local/bin:/usr/bin:/bin" });
          env.TEST = "changed";
          const secure = yield* SecureRandom.SecureRandom;
          expect(yield* secure.uuidV4()).toBe("01010101-0101-4101-8101-010101010101");
          expect(yield* secure.uuidV4()).toBe("02020202-0202-4202-8202-020202020202");
          expect(yield* Random.nextIntBetween(0, 0xffffff)).toBe(1);
          expect(yield* Random.nextIntBetween(0, 0xffffff)).toBe(2);
        }).pipe(Effect.provide(layer));
      }
    }),
);

it.effect(
  "HostProcess: scripts process probes and exact draws, rejecting unexpected operations",
  () =>
    Effect.gen(function* () {
      const signal = yield* HostProcess.Signal;
      expect(signal(210, 0)).toBe(true);
      expect(signal(301, 0)).toBe(true);
      expect(() => signal(201, 0)).toThrow("ESRCH");
      expect(() => signal(210, "SIGTERM")).toThrow("Unexpected signal");
      expect(yield* HostProcess.UserId).toBeUndefined();
      expect(yield* HostProcess.Environment).toEqual({ TEMP: "C:\\Temp" });
      expect(yield* Random.next).toBe(0.75);
      expect(yield* Random.nextInt).toBe(1);
      expect((yield* Effect.exit(Random.next))._tag).toBe("Failure");
      const secure = yield* SecureRandom.SecureRandom;
      expect(yield* secure.randomBytes(2)).toEqual(new Uint8Array([0, 255]));
      expect((yield* Effect.exit(secure.randomBytes(1)))._tag).toBe("Failure");
    }).pipe(
      Effect.provide(
        mockDeviceRuntime({
          platform: "win32",
          env: { TEMP: "C:\\Temp" },
          pid: 210,
          running: [301],
          draws: [0.75, 0.5],
          bytes: [0, 255],
        }),
      ),
    ),
);

it.effect.each([{ pid: 0 }, { uid: -1 }, { draws: [1] }, { bytes: [256] }])(
  "HostProcess: rejects impossible overrides %j",
  (config) =>
    Effect.gen(function* () {
      expect(
        (yield* Effect.exit(Effect.provide(HostProcess.Platform, mockDeviceRuntime(config))))._tag,
      ).toBe("Failure");
    }),
);
