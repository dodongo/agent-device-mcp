import { deviceDirectoryInfo } from "./DeviceEnvironment.test-support.ts";
import { deviceRuntime } from "./internal/HostProcess.test-support.ts";
import { expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { HttpEffect, HttpRouter, HttpServer, HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import { NetAddress } from "effect/net";
import * as Scheduler from "effect/Scheduler";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import { ThreadId } from "./baseSchemas.ts";
import { ProjectId } from "./baseSchemas.ts";
import { DEFAULT_DEVICE_SETTINGS } from "./DeviceEnvironment.ts";
import {
  DeviceConfigurationSource,
  DeviceOwnership,
  deviceAccessWithoutProject,
  serveDevice,
  type DeviceTransportOptions,
} from "./DeviceServer.ts";
import * as DeviceService from "./DeviceService.ts";
import { DeviceListener } from "./internal/deviceMcpTransport.ts";
import { DeviceOperationError } from "./schemas.ts";

const settings = {
  ...DEFAULT_DEVICE_SETTINGS,
  enableDeviceSupport: true,
  enableAgentDeviceAccess: true,
  deviceOnboardingCompleted: true,
  projectSettingsOverrides: {},
  secretProviders: {},
};

it("deviceAccessWithoutProject: withholds access for disabled settings and project overrides", () => {
  expect(deviceAccessWithoutProject(settings)).toBe(true);
  expect(deviceAccessWithoutProject({ ...settings, enableDeviceSupport: false })).toBe(false);
  expect(deviceAccessWithoutProject({ ...settings, enableAgentDeviceAccess: false })).toBe(false);
  expect(
    deviceAccessWithoutProject({
      ...settings,
      projectSettingsOverrides: { [ProjectId.make("project")]: { enableAgentDeviceAccess: true } },
    }),
  ).toBe(false);
});

const startDevice = (
  readSettings: () => typeof settings = () => settings,
  beforeClose: (threadId: ThreadId) => Effect.Effect<void, DeviceOperationError> = () =>
    Effect.void,
) =>
  Effect.gen(function* () {
    const published = yield* Deferred.make<string>();
    const bound = yield* Deferred.make<(request: Request) => Promise<Response>>();
    const files = new Map<string, string>();
    const transport = yield* Deferred.make<DeviceTransportOptions>();
    const address = yield* Effect.fromResult(
      NetAddress.inetAddressV4(NetAddress.ipv4Loopback, 12345),
    );
    const server = Layer.succeed(
      HttpServer.HttpServer,
      HttpServer.make({
        address,
        serve: (app, middleware) =>
          Deferred.succeed(bound, HttpEffect.toWebHandler(app, middleware)),
      }),
    );
    const fs = FileSystem.makeNoop({
      makeDirectory: () => Effect.void,
      lstat: () => Effect.succeed(deviceDirectoryInfo),
      writeFileString: (path, contents, options) =>
        Effect.sync(() => {
          expect(options).toEqual({ mode: 0o600, flag: "wx" });
          files.set(path, contents);
        }),
      rename: (from, to) =>
        Effect.gen(function* () {
          expect(from).toBe("/test/device/endpoint.json.42.tmp");
          expect(to).toBe("/test/device/endpoint.json");
          const contents = yield* Effect.fromNullishOr(files.get(from));
          files.delete(from);
          files.set(to, contents);
          yield* Deferred.succeed(published, contents);
        }).pipe(Effect.orDie),
      remove: (path) =>
        Effect.sync(() => {
          files.delete(path);
        }),
    });
    const closed: string[] = [];
    const device = Layer.effect(
      DeviceService.DeviceService,
      DeviceService.makeWithHosts(new Map()).pipe(
        Effect.map((service) => ({
          ...service,
          close: (input) =>
            Effect.sync(() => closed.push(input.threadId)).pipe(
              Effect.andThen(beforeClose(input.threadId)),
              Effect.andThen(service.close(input)),
            ),
        })),
      ),
    );
    const fiber = yield* serveDevice(device, {
      baseDir: "/test",
      stateDir: "/test",
      environmentIdPath: "/test/environment-id",
      version: "test",
      accessOffReason: "Disabled by test",
      routes: (options) =>
        Layer.merge(
          Layer.effectDiscard(Deferred.succeed(transport, options)),
          HttpRouter.add(
            "GET",
            "/host-route",
            Effect.succeed(HttpServerResponse.empty({ status: 204 })),
          ),
        ),
    }).pipe(
      Effect.scoped,
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provide(deviceRuntime),
      Effect.provideService(DeviceListener, server),
      Effect.provideService(DeviceOwnership, (path) =>
        Effect.sync(() => {
          expect(path).toBe("/test/device/server-owner.sqlite");
        }),
      ),
      Effect.provideService(DeviceConfigurationSource, {
        read: Effect.sync(readSettings),
        watch: Effect.succeed(Stream.empty),
      }),
      Effect.forkScoped,
    );
    const { payload, request, options } = yield* Effect.raceFirst(
      Effect.all({
        payload: Deferred.await(published),
        request: Deferred.await(bound),
        options: Deferred.await(transport),
      }),
      Fiber.join(fiber).pipe(
        Effect.andThen(Effect.die(new Error("Device server stopped before startup"))),
      ),
    );
    const endpoint = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(
        Schema.Struct({
          pid: Schema.Number,
          port: Schema.Number,
          version: Schema.String,
          token: Schema.String,
          hostToken: Schema.String,
        }),
      ),
    )(payload);
    return { closed, endpoint, fiber, files, options, request };
  });

const drainCall = (options: DeviceTransportOptions, id: string) =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const draining = yield* Deferred.make<void>();
    const unblock = yield* Deferred.make<void>();
    const call = yield* options
      .call(
        id,
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.ensuring(
            Deferred.succeed(draining, undefined).pipe(Effect.andThen(Deferred.await(unblock))),
          ),
        ),
      )
      .pipe(Effect.forkScoped);
    yield* Deferred.await(started);
    const close = yield* options.close(id).pipe(Effect.forkScoped);
    const resume = Deferred.succeed(unblock, undefined);
    yield* Effect.addFinalizer(() => resume);
    yield* Deferred.await(draining);
    return { call, close, resume };
  });

const pauseFirstDispatch = (shouldYield: (queued: boolean) => boolean) =>
  Effect.gen(function* () {
    const queued = yield* Deferred.make<() => void>();
    const defaultScheduler = new Scheduler.MixedScheduler();
    let pausing = true;
    const scheduler = Object.assign(
      new Scheduler.MixedScheduler("async", (wake) =>
        Deferred.doneUnsafe(queued, Exit.succeed(wake))
          ? () => {}
          : defaultScheduler.setImmediate(wake),
      ),
      { shouldYield: () => pausing && shouldYield(Deferred.isDoneUnsafe(queued)) },
    );
    const paused = Deferred.await(queued).pipe(
      Effect.map((wake) =>
        Effect.sync(() => {
          pausing = false;
          wake();
        }),
      ),
    );
    return { paused, scheduler };
  });

it.effect(
  "serveDevice: publishes a private endpoint and serves isolated agent and host tool lists",
  () =>
    Effect.gen(function* () {
      let sourceSettings = settings;
      const { closed, endpoint, fiber, files, options, request } = yield* startDevice(
        () => sourceSettings,
      );
      expect(endpoint).toMatchObject({ pid: 42, port: 12345, version: "test" });
      expect(endpoint.token).not.toBe(endpoint.hostToken);
      const send = (headers: Headers, method: string, params: object = {}) =>
        Effect.promise(() =>
          request(
            new Request("http://localhost/mcp", {
              method: "POST",
              headers,
              body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
            }),
          ),
        );
      const headers = new Headers({
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      });
      expect((yield* send(headers, "initialize")).status).toBe(401);
      for (const host of [false, true]) {
        headers.delete("mcp-session-id");
        headers.set("authorization", `Bearer ${host ? endpoint.hostToken : endpoint.token}`);
        headers.set("origin", "http://localhost");
        expect((yield* send(headers, "initialize")).status).toBe(403);
        headers.delete("origin");
        headers.set("mcp-workspace-root", "relative");
        expect((yield* send(headers, "initialize")).status).toBe(400);
        headers.set("mcp-workspace-root", "/test");
        const init = yield* send(headers, "initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "1" },
        });
        expect(init.status).toBe(200);
        headers.set(
          "mcp-session-id",
          yield* Effect.fromNullishOr(init.headers.get("mcp-session-id")),
        );
        const list = yield* send(headers, "tools/list");
        expect(list.status).toBe(200);
        const body = yield* Effect.promise(() => list.json()).pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(
              Schema.Struct({
                result: Schema.Struct({
                  tools: Schema.Array(
                    Schema.Struct({ name: Schema.String, description: Schema.String }),
                  ),
                }),
              }),
            ),
          ),
        );
        expect(body.result.tools.map(({ name }) => name)).toEqual([
          ...(host ? ["device_configure"] : []),
          "device_list",
          "device_open",
          "device_close",
          "device_screenshot",
        ]);
        const open = body.result.tools.find(({ name }) => name === "device_open");
        expect(open?.description).toContain("pinned `agent-device`");
        expect(open?.description.split(/\s+/).length).toBeLessThanOrEqual(95);
        if (!host) {
          const screenshot = yield* send(headers, "tools/call", {
            name: "device_screenshot",
            arguments: {},
          });
          expect(yield* Effect.promise(() => screenshot.json())).toMatchObject({
            result: {
              isError: true,
              content: [
                { type: "text", text: "No device is open in this thread. Call device_open first." },
              ],
            },
          });
        }
        headers.set("authorization", `Bearer ${host ? endpoint.token : endpoint.hostToken}`);
        expect((yield* send(headers, "tools/list")).status).toBe(404);
        headers.set("authorization", `Bearer ${host ? endpoint.hostToken : endpoint.token}`);
        const deleted = yield* Effect.promise(() =>
          request(new Request("http://localhost/mcp", { method: "DELETE", headers })),
        );
        expect(deleted.status).toBe(204);
      }
      const hostHeaders = { authorization: `Bearer ${endpoint.hostToken}` };
      expect(
        (yield* Effect.promise(() => request(new Request("http://localhost/host-route")))).status,
      ).toBe(204);
      const get = (headers: Record<string, string>) =>
        Effect.promise(() => request(new Request("http://localhost/mcp", { headers })));
      expect((yield* get(hostHeaders)).status).toBe(200);
      expect((yield* get({ ...hostHeaders, "mcp-session-id": "unknown" })).status).toBe(404);
      const invalid = yield* Effect.flip(options.configure({ enableDeviceSupport: "true" }));
      expect(invalid._tag).toBe("InvalidParams");
      expect((yield* options.configure(settings)).content).toEqual([
        { type: "text", text: "Device configuration applied." },
      ]);
      yield* options.open("unattached", "/test", false, undefined);
      yield* TestClock.adjust("9 seconds");
      expect(options.isHost("unattached")).toBe(false);
      yield* TestClock.adjust("1 second");
      expect(options.isHost("unattached")).toBeUndefined();
      yield* options.open("attached", "/test", false, undefined);
      expect(options.attach("attached")).toBe(true);
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* options.connectRpc(new Set([ThreadId.make("rpc-thread")]));
          sourceSettings = { ...settings, enableAgentDeviceAccess: false };
          expect(yield* options.caller("attached").requireDeviceAccess).toBe("attached");
        }),
      );
      expect(closed).toContain("rpc-thread");
      expect((yield* options.device.state).agentAccessEnabled).toBe(false);
      expect(
        (yield* Effect.flip(options.caller("attached").requireDeviceAccess)).message,
      ).toContain("Disabled by test");
      yield* options.close("attached");
      yield* Effect.scoped(options.connectRpc(new Set()));
      expect((yield* get(hostHeaders)).status).toBe(503);
      yield* Fiber.join(fiber);
      expect(files.size).toBe(0);
    }).pipe(Effect.scoped),
);

it.effect("serveDevice: admits only one heartbeat stream per lease", () =>
  Effect.gen(function* () {
    const { closed, endpoint, options, request } = yield* startDevice();
    yield* options.open("lease", undefined, true, undefined);
    const get = Effect.promise(() =>
      request(
        new Request("http://localhost/mcp", {
          headers: { authorization: `Bearer ${endpoint.hostToken}`, "mcp-session-id": "lease" },
        }),
      ),
    );
    const lease = yield* get;
    const duplicate = yield* get;
    expect(lease.status).toBe(200);
    expect(duplicate.status).toBe(404);
    const body = yield* Effect.fromNullishOr(lease.body);
    yield* Effect.promise(() => body.cancel());
    expect(options.isHost("lease")).toBeUndefined();
    yield* options.close("lease");
    expect(closed).toEqual(["lease"]);
  }).pipe(Effect.scoped),
);

it.effect("serveDevice: attaching and closing cancel outstanding attach timers", () =>
  Effect.gen(function* () {
    const { options } = yield* startDevice();
    const clock = yield* Clock.Clock;
    let timers = 0;
    const open = (id: string) => options.open(id, undefined, false, undefined).pipe(
      Effect.provideService(Clock.Clock, {
        ...clock,
        sleep: (duration) => Effect.suspend(() => {
          timers++;
          return clock.sleep(duration).pipe(Effect.ensuring(Effect.sync(() => { timers--; })));
        }),
      }),
    );
    yield* open("attached");
    yield* open("closed");
    yield* TestClock.adjust("1 second");
    expect(timers).toBe(2);
    expect(options.attach("attached")).toBe(true);
    yield* options.close("closed");
    yield* TestClock.adjust("1 second");
    expect(timers).toBe(0);
  }).pipe(Effect.scoped),
);

it.effect("serveDevice: a closed lease's deadline does not expire its replacement", () =>
  Effect.gen(function* () {
    const { closed, options } = yield* startDevice();
    yield* options.open("reused", "/old", false, undefined);
    yield* TestClock.adjust("5 seconds");
    yield* options.close("reused");
    yield* options.open("reused", "/new", true, undefined);
    yield* TestClock.adjust("5 seconds");
    expect(options.isHost("reused")).toBe(true);
    expect(closed).toEqual(["reused"]);
    yield* TestClock.adjust("5 seconds");
    expect(options.isHost("reused")).toBeUndefined();
    expect(closed).toEqual(["reused", "reused"]);
  }).pipe(Effect.scoped),
);

it.effect("serveDevice: a closed stream cannot release a replacement lease", () =>
  Effect.gen(function* () {
    const { closed, options } = yield* startDevice();
    yield* options.open("reused", "/old", false, undefined);
    expect(options.attach("reused")).toBe(true);
    const oldRelease = options.release("reused");
    yield* options.close("reused");
    yield* options.open("reused", "/new", true, undefined);
    expect(options.attach("reused")).toBe(true);
    yield* oldRelease;
    expect(options.isHost("reused")).toBe(true);
    expect(closed).toEqual(["reused"]);
    yield* options.close("reused");
    expect(closed).toEqual(["reused", "reused"]);
  }).pipe(Effect.scoped),
);

it.effect("serveDevice: a closing owner cannot remove a replacement lease on another thread", () =>
  Effect.gen(function* () {
    const closeStarted = yield* Deferred.make<void>();
    const unblock = yield* Deferred.make<void>();
    const { closed, options } = yield* startDevice(undefined, (threadId) =>
      threadId === "old-owner"
        ? Deferred.succeed(closeStarted, undefined).pipe(Effect.andThen(Deferred.await(unblock)))
        : Effect.void,
    );
    yield* options.open("reused", "/old", false, "old-owner");
    yield* options.close("reused");
    yield* TestClock.adjust("10 seconds");
    yield* Deferred.await(closeStarted);
    const oldOwner = ThreadId.make("old-owner");
    expect(yield* options.caller(undefined).workspaceRoot(oldOwner)).toBeUndefined();
    const waiting = yield* options
      .open("returning", "/returning", false, oldOwner)
      .pipe(Effect.forkScoped({ startImmediately: true }));
    expect(waiting.pollUnsafe()).toBeUndefined();
    expect(options.isHost("returning")).toBeUndefined();
    yield* options.open("reused", "/new", true, "new-owner");
    expect(options.attach("reused")).toBe(true);
    yield* Deferred.succeed(unblock, undefined);
    yield* Fiber.join(waiting);
    expect(options.isHost("returning")).toBe(false);
    expect(yield* options.caller(undefined).workspaceRoot(oldOwner)).toBe("/returning");
    expect(options.isHost("reused")).toBe(true);
    expect(closed).toEqual(["old-owner"]);
  }).pipe(Effect.scoped),
);

it.effect("serveDevice: draining a replaced lease cannot close the live thread", () =>
  Effect.gen(function* () {
    const { closed, options } = yield* startDevice();
    yield* options.open("reused", "/old", false, undefined);
    expect(options.attach("reused")).toBe(true);
    const { call, close, resume } = yield* drainCall(options, "reused");
    expect(options.attach("reused")).toBe(false);
    yield* options.release("reused");
    yield* options.close("reused");
    expect(closed).toEqual([]);
    yield* options.open("reused", "/new", true, undefined);
    expect(options.attach("reused")).toBe(true);
    yield* resume;
    yield* Fiber.join(close);
    expect((yield* Fiber.await(call))._tag).toBe("Failure");
    expect(options.isHost("reused")).toBe(true);
    expect(closed).toEqual([]);
    yield* options.close("reused");
    expect(closed).toEqual(["reused"]);
  }).pipe(Effect.scoped),
);

it.effect("serveDevice: waits for both leases to drain before closing a reused thread once", () =>
  Effect.gen(function* () {
    const { closed, options } = yield* startDevice();
    yield* options.open("reused", "/old", false, undefined);
    const { call, close, resume } = yield* drainCall(options, "reused");
    yield* options.open("reused", "/new", true, undefined);
    yield* options.close("reused");
    expect(closed).toEqual([]);
    yield* resume;
    yield* Fiber.join(close);
    expect((yield* Fiber.await(call))._tag).toBe("Failure");
    expect(closed).toEqual(["reused"]);
  }).pipe(Effect.scoped),
);

it.effect("serveDevice: a duplicate open cannot replace a live lease", () =>
  Effect.gen(function* () {
    const { closed, options } = yield* startDevice();
    yield* options.open("lease", "/original", false, undefined);
    expect(options.attach("lease")).toBe(true);
    yield* options.open("lease", "/replacement", true, "other-owner");
    expect(options.isHost("lease")).toBe(false);
    expect(yield* options.caller("lease").workspaceRoot(ThreadId.make("lease"))).toBe("/original");
    yield* TestClock.adjust("10 seconds");
    expect(options.isHost("lease")).toBe(false);
    yield* options.close("lease");
    expect(closed).toEqual(["lease"]);
  }).pipe(Effect.scoped),
);

it.effect("serveDevice: queued calls cannot start after their lease is closed", () =>
  Effect.gen(function* () {
    const { options } = yield* startDevice();
    expect(yield* options.call(undefined, Effect.succeed("stateless"))).toBe("stateless");
    const { scheduler, paused } = yield* pauseFirstDispatch((queued) => queued);
    let called = false;
    yield* options.open("lease", "/old", false, undefined);
    const call = yield* options
      .call(
        "lease",
        Effect.sync(() => {
          called = true;
        }),
      )
      .pipe(
        Effect.provideService(Scheduler.Scheduler, scheduler),
        Effect.forkScoped({ startImmediately: true }),
      );
    const resume = yield* paused;
    yield* options.close("lease");
    yield* options.open("lease", "/new", true, undefined);
    yield* resume;
    expect((yield* Fiber.await(call))._tag).toBe("Failure");
    expect(called).toBe(false);
    expect(options.isHost("lease")).toBe(true);
  }).pipe(Effect.scoped),
);

it.effect(
  "serveDevice: an interrupted open cannot leave a pending lease without its deadline",
  () =>
    Effect.gen(function* () {
      const { closed, options } = yield* startDevice();
      const { scheduler, paused } = yield* pauseFirstDispatch(
        () => options.isHost("opening") !== undefined,
      );
      const opening = yield* options
        .open("opening", "/test", false, undefined)
        .pipe(
          Effect.provideService(Scheduler.Scheduler, scheduler),
          Effect.forkScoped({ startImmediately: true }),
        );
      const resume = yield* paused;
      const interruption = yield* Fiber.interrupt(opening).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* resume;
      yield* Fiber.join(interruption);
      expect((yield* Fiber.await(opening))._tag).toBe("Failure");
      yield* TestClock.adjust("10 seconds");
      expect(options.isHost("opening")).toBeUndefined();
      expect(closed).toEqual(["opening"]);
    }).pipe(Effect.scoped),
);

it.effect(
  "serveDevice: reconnecting with a new session keeps the owner's thread until the last lease ends",
  () =>
    Effect.gen(function* () {
      const { closed, options } = yield* startDevice();
      yield* options.open("first", "/first", false, "owner");
      expect(options.attach("first")).toBe(true);
      yield* options.close("first");
      yield* options.open("second", "/second", false, "owner");
      expect(options.attach("second")).toBe(true);
      yield* TestClock.adjust("10 seconds");
      expect(options.isHost("first")).toBeUndefined();
      expect(options.isHost("second")).toBe(false);
      expect(closed).toEqual([]);
      yield* options.release("second");
      yield* TestClock.adjust("10 seconds");
      expect(options.isHost("second")).toBeUndefined();
      expect(closed).toEqual(["owner"]);
    }).pipe(Effect.scoped),
);

it.effect(
  "serveDevice: failed thread close settles its lease and lets the next session try again",
  () =>
    Effect.gen(function* () {
      let attempts = 0;
      const { closed, options } = yield* startDevice(undefined, () =>
        Effect.suspend(() =>
          ++attempts === 1
            ? Effect.fail(
                new DeviceOperationError({
                  operation: "close",
                  reason: "hub_rejected",
                  cause: new Error("Device disconnected"),
                }),
              )
            : Effect.void,
        ),
      );
      yield* options.open("first", "/first", false, undefined);
      yield* options.close("first");
      expect(options.attach("first")).toBe(false);
      yield* options
        .open("second", "/second", true, "first")
        .pipe(Effect.forkScoped({ startImmediately: true }));
      expect(options.attach("second")).toBe(true);
      yield* options.close("second");
      yield* TestClock.adjust("10 seconds");
      expect(closed).toEqual(["first", "first"]);
    }).pipe(Effect.scoped),
);

it.effect("serveDevice: shutdown drains pending, attached, and already closing leases", () =>
  Effect.gen(function* () {
    const { closed, fiber, options } = yield* startDevice();
    yield* options.open("pending", "/pending", false, "owner");
    yield* options.open("attached", "/attached", false, "owner");
    expect(options.attach("attached")).toBe(true);
    yield* options.open("closing", "/closing", false, "owner");
    yield* options.close("closing");
    expect(closed).toEqual([]);
    yield* Fiber.interrupt(fiber);
    expect(options.isHost("pending")).toBeUndefined();
    expect(options.isHost("attached")).toBeUndefined();
    expect(options.isHost("closing")).toBeUndefined();
    expect(closed).toEqual(["owner"]);
  }).pipe(Effect.scoped),
);
