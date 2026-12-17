import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { deviceDirectoryInfo } from "./DeviceEnvironment.test-support.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { TestClock } from "effect/testing";

import { DeviceEndpointClient } from "./deviceEndpoint.ts";
import { DeviceOwnership, serveDevice } from "./DeviceServer.ts";
import * as DeviceService from "./DeviceService.ts";

it.effect(
  "serveDevice: probes the lock holder until it publishes or the retry budget expires",
  () =>
    Effect.gen(function* () {
      const liveFs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* liveFs.makeTempDirectoryScoped();
      const stateDir = path.join(baseDir, "userdata");
      const lockDir = path.join(stateDir, "device");
      const lock = yield* DeviceOwnership;
      yield* liveFs.makeDirectory(lockDir, { recursive: true });
      yield* lock(path.join(lockDir, "server-owner.sqlite"));
      const conflict = yield* Effect.flip(lock(path.join(lockDir, "server-owner.sqlite")));
      expect(conflict._tag).toBe("ServerAlreadyRunningError");
      let attempts = 0;
      let ready = false;
      const token = "device-token".repeat(3);
      const fs = FileSystem.makeNoop({
        makeDirectory: () => Effect.void,
        lstat: () => Effect.succeed(deviceDirectoryInfo),
        readFileString: () =>
          Effect.sync(() => JSON.stringify({ pid: 42, port: 12345, token, version: "test" })),
      });
      const probe = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.sync(() => {
            attempts++;
            return HttpClientResponse.fromWeb(
              request,
              new Response("", { status: ready ? 200 : 503 }),
            );
          }),
        ),
      );
      const start = serveDevice(
        Layer.effect(DeviceService.DeviceService, Effect.die("Unexpected device start")),
        {
          baseDir,
          stateDir,
          environmentIdPath: path.join(stateDir, "environment-id"),
          version: "test",
          accessOffReason: "Disabled",
        },
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(DeviceOwnership, () => Effect.fail(conflict)),
        Effect.provideService(DeviceEndpointClient, probe),
        Effect.scoped,
      );
      const waiting = yield* start.pipe(Effect.forkScoped);
      yield* TestClock.adjust("100 millis");
      expect(attempts).toBeGreaterThan(0);
      ready = true;
      yield* TestClock.adjust("100 millis");
      yield* Fiber.join(waiting);
      ready = false;
      const unanswering = yield* start.pipe(Effect.flip, Effect.forkScoped);
      yield* TestClock.adjust("14 seconds");
      expect(unanswering.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("1100 millis");
      expect(yield* Fiber.join(unanswering)).toMatchObject({ _tag: "DeviceServerNotReadyError" });
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);
