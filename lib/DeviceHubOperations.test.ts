import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import {
  HttpClient,
  HttpClientError,
  HttpClientResponse,
  type HttpClientRequest,
} from "effect/http";
import * as TestClock from "effect/testing/TestClock";

import type { DeviceHostReady } from "./DeviceHost.ts";
import { makeDeviceHubOperations } from "./DeviceHubOperations.ts";
import { LOCAL_DEVICE_HOST_ID } from "./schemas.ts";

it.effect("list: recover emulator names and physical devices when hub discovery fails", () =>
  Effect.gen(function* () {
    const calls: string[] = [];
    const replies = new Map([
      [
        "adb devices -l",
        "List of devices attached\nemulator-5554 device\nemulator-5556 device\nphone device\n",
      ],
      [
        "adb -s emulator-5554 shell getprop",
        "[ro.kernel.qemu]: [1]\n[ro.build.version.release]: [37]",
      ],
      [
        "adb -s emulator-5556 shell getprop",
        "[ro.boot.qemu]: [1]\n[ro.build.version.release]: [15.1]",
      ],
      ["adb -s phone shell getprop", ""],
      ["adb -s emulator-5554 emu avd name", "\nOK\nKO stale\n Pixel_API_37 \n"],
      ["adb -s emulator-5556 emu avd name", "OK\n"],
      ["emulator -list-avds", "Pixel_API_37\nCold_AVD\n"],
      ["xcrun simctl list devices --json", '{"devices":{}}'],
    ]);
    const avdWarning = "[android-utils] Failed to run `avdmanager list avd`:";
    const plistWarning =
      "[apple-utils] Failed to read CoreSimulator plist at /CoreSimulator/Devices/stale/device.plist:";
    const operations = makeDeviceHubOperations({
      hostId: LOCAL_DEVICE_HOST_ID,
      origin: "http://device.test",
      http: HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({
              simulators: [],
              emulators: [],
              errors: [{ message: avdWarning }, { message: plistWarning }],
            }),
          ),
        ),
      ),
      run: (command, args) =>
        Effect.sync(() => {
          const call = [command, ...args].join(" ");
          calls.push(call);
          const stdout = replies.get(call);
          expect(stdout).toBeDefined();
          return { code: 0, stdout: stdout ?? "", stderr: "" };
        }),
      platformAvailable: () => Effect.succeed(true),
    });
    const listed = yield* operations.list;
    expect(
      listed.devices.map(({ name, version, physical, booted }) => ({
        name,
        version,
        physical,
        booted,
      })),
    ).toEqual([
      { name: "Pixel_API_37", version: "Android 37.0", physical: false, booted: true },
      { name: "emulator-5556", version: "Android 15.1", physical: false, booted: true },
      { name: "phone", version: "Android", physical: true, booted: true },
      { name: "Cold_AVD", version: "Android", physical: false, booted: false },
    ]);
    expect(listed.detail).toBe(`${avdWarning}\n${plistWarning}`);
    expect(listed.androidDiscoveryIncomplete).toBe(false);
    expect(calls).toEqual([
      "xcrun simctl list devices --json",
      "adb devices -l",
      "adb -s emulator-5554 shell getprop",
      "adb -s emulator-5554 emu avd name",
      "adb -s emulator-5556 shell getprop",
      "adb -s emulator-5556 emu avd name",
      "adb -s phone shell getprop",
      "emulator -list-avds",
    ]);
  }),
);

describe("list: simulators the hub hides until they boot", () => {
  const hubSimulator = {
    id: "booted-once",
    name: "Hub name",
    platform: "ios",
    version: "iOS 27.0",
    booted: true,
    physical: false,
  } as const;
  const simctl = (udid: string, isAvailable = true) => ({
    udid,
    name: udid,
    state: "Shutdown",
    isAvailable,
  });
  const list = (reply: { code: number; stdout: string }, errors: { message: string }[] = []) =>
    makeDeviceHubOperations({
      hostId: LOCAL_DEVICE_HOST_ID,
      origin: "http://device.test",
      http: HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({
              simulators: errors.length > 0 ? [] : [hubSimulator],
              emulators: [],
              errors,
            }),
          ),
        ),
      ),
      run: (command, args) =>
        Effect.sync(() => {
          expect([command, ...args].join(" ")).toBe("xcrun simctl list devices --json");
          return { ...reply, stderr: "" };
        }),
      platformAvailable: (platform) => Effect.succeed(platform === "ios"),
    }).list;
  const prefix = "com.apple.CoreSimulator.SimRuntime.";
  const stdout = JSON.stringify({
    devices: {
      [`${prefix}iOS-27-0`]: [simctl("booted-once"), simctl("fresh"), simctl("broken", false)],
      [`${prefix}watchOS-27-0`]: [simctl("watch")],
    },
  });

  it.effect("adds available iOS simulators and keeps the hub's entry for known ones", () =>
    Effect.gen(function* () {
      const listed = yield* list({ code: 0, stdout });
      expect(listed.devices).toEqual([
        hubSimulator,
        {
          id: "fresh",
          name: "fresh",
          platform: "ios",
          version: "iOS 27.0",
          booted: false,
          physical: false,
        },
      ]);
      expect(listed.detail).toBeUndefined();
    }),
  );

  it.effect.each([
    { code: 1, stdout: "" },
    { code: 0, stdout: "{" },
  ])("keeps the hub's simulators and reports an unusable simctl listing: %o", (reply) =>
    Effect.gen(function* () {
      const listed = yield* list(reply);
      expect(listed.devices).toEqual([hubSimulator]);
      expect(listed.detail).toContain("xcrun simctl list devices");
    }),
  );

  it.effect("reports only the hub's error when the hub could not list simulators", () =>
    Effect.gen(function* () {
      const message = "[apple-utils] Failed to run `xcrun simctl list devices --json`:";
      const listed = yield* list({ code: 1, stdout: "" }, [{ message }]);
      expect(listed).toMatchObject({ devices: [], detail: message, incompletePlatforms: ["ios"] });
    }),
  );
});

const unreachable = (request: HttpClientRequest.HttpClientRequest) =>
  Effect.fail(
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({ request, description: "connection reset" }),
    }),
  );

it.effect("shutdown: keeps the hub rejection when adb cannot confirm an exit", () =>
  Effect.gen(function* () {
    const commands: string[] = [];
    const operations = makeDeviceHubOperations({
      hostId: LOCAL_DEVICE_HOST_ID,
      origin: "http://device.test",
      http: HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ ok: false }))),
      ),
      run: (command, args) =>
        Effect.sync(() => {
          commands.push([command, ...args].join(" "));
          return { code: 127, stdout: "", stderr: "adb spawn failed" };
        }),
      platformAvailable: () => Effect.succeed(true),
    });
    for (const id of ["phone", "emulator-5554"]) {
      const failure = yield* operations.shutdown({ id, platform: "android" }).pipe(Effect.flip);
      expect(failure).toMatchObject({ operation: "shutdown", reason: "hub_rejected" });
    }
    expect(commands).toEqual(["adb devices"]);
  }),
);

it.effect.each(["unreachable", "rejected"] as const)(
  "screenshot: reports %s failures without losing the operation",
  (kind) =>
    Effect.gen(function* () {
      const commands: string[][] = [];
      const operations = makeDeviceHubOperations({
        hostId: LOCAL_DEVICE_HOST_ID,
        origin: "http://device.test",
        http: HttpClient.make((request) =>
          kind === "unreachable"
            ? unreachable(request)
            : Effect.succeed(
                HttpClientResponse.fromWeb(request, new Response("down", { status: 500 })),
              ),
        ),
        run: (command, args) =>
          Effect.sync(() => {
            commands.push([command, ...args]);
            return { code: 17, stdout: "", stderr: "simulator is offline\n" };
          }),
        platformAvailable: () => Effect.succeed(true),
      });
      const failure = yield* operations
        .screenshot({
          id: "ios-id",
          name: "iOS simulator",
          platform: "ios",
          version: "iOS 26.0",
          booted: true,
          physical: false,
        })
        .pipe(Effect.flip);
      if (kind === "unreachable") {
        expect(failure).toMatchObject({ operation: "screenshot", reason: "request_failed" });
        expect(commands).toEqual([]);
      } else {
        expect(failure).toMatchObject({
          operation: "screenshot",
          reason: "command_failed",
          exitCode: 17,
          cause: "simulator is offline",
        });
        expect(commands).toEqual([["sh", "-c", expect.stringContaining("simctl"), "sh", "ios-id"]]);
      }
    }),
);

describe("Android boot and stream readiness", () => {
  const avd = {
    id: "Medium_Phone_API_37.0",
    name: "Medium_Phone_API_37.0",
    version: "Android",
    platform: "android" as const,
    booted: false,
    physical: false,
  };
  const makeOps = (http: HttpClient.HttpClient, run: DeviceHostReady["run"]) =>
    makeDeviceHubOperations({
      hostId: LOCAL_DEVICE_HOST_ID,
      origin: "http://device.test",
      http,
      run,
      platformAvailable: () => Effect.succeed(true),
    });
  const adbBooted: DeviceHostReady["run"] = (command, args) =>
    Effect.succeed(
      command === "adb" && args.includes("sys.boot_completed")
        ? { code: 0, stdout: "1\n", stderr: "" }
        : { code: 0, stdout: "List of devices attached\nemulator-5554\tdevice\n", stderr: "" },
    );

  it.effect("boots the emulator, checks adb and warms its stream in order", () =>
    Effect.gen(function* () {
      const calls: string[] = [];
      const operations = makeOps(
        HttpClient.make((request) =>
          Effect.sync(() => {
            const url = new URL(request.url);
            calls.push(url.pathname + url.search);
            return HttpClientResponse.fromWeb(
              request,
              Response.json(
                url.pathname === "/api/devices/boot"
                  ? { ok: true, serial: "emulator-5554" }
                  : { ok: true, status: "streaming" },
              ),
            );
          }),
        ),
        (command, args) =>
          Effect.sync(() => {
            calls.push([command, ...args].join(" "));
            return { code: 0, stdout: "1\n", stderr: "" };
          }),
      );
      expect(yield* operations.boot(avd)).toBe("emulator-5554");
      expect(calls).toEqual([
        "/api/devices/boot",
        "adb -s emulator-5554 shell getprop sys.boot_completed",
        "/vendor/serve-emu/health?device=emulator-5554",
      ]);
    }),
  );

  it.effect("waits for sys.boot_completed=1 beyond the hub boot window and warms serve-emu", () =>
    Effect.gen(function* () {
      let bootCompletedPolls = 0;
      let healthCalls = 0;
      let warmed = false;
      const bootStarted = yield* Deferred.make<void>();
      const bootPollReady = yield* Deferred.make<void>();
      const healthStarted = yield* Deferred.make<void>();

      const operations = makeOps(
        HttpClient.make((request) =>
          Effect.gen(function* () {
            const url = new URL(request.url);
            if (url.pathname === "/api/devices/boot") {
              yield* Deferred.succeed(bootStarted, undefined);
              yield* Effect.sleep(Duration.seconds(178));
              return HttpClientResponse.fromWeb(
                request,
                Response.json({ ok: true, serial: "emulator-5554" }),
              );
            }
            if (url.pathname === "/vendor/serve-emu/health") {
              expect(url.searchParams.get("device")).toBe("emulator-5554");
              healthCalls++;
              if (healthCalls === 1) {
                yield* Deferred.succeed(healthStarted, undefined);
                yield* Effect.sleep(Duration.seconds(20));
                return HttpClientResponse.fromWeb(
                  request,
                  Response.json({ ok: false, error: "transient scrcpy error" }, { status: 503 }),
                );
              }
              warmed = true;
              return HttpClientResponse.fromWeb(
                request,
                Response.json({ ok: true, status: "streaming" }),
              );
            }
            throw new Error(`Unexpected hub request: ${request.url}`);
          }),
        ),
        (command, args) =>
          Effect.gen(function* () {
            if (command === "adb" && args.includes("sys.boot_completed")) {
              bootCompletedPolls++;
              if (bootCompletedPolls === 1) yield* Deferred.succeed(bootPollReady, undefined);
              return { code: 0, stdout: bootCompletedPolls >= 3 ? "1\r\n" : "\n", stderr: "" };
            }
            return {
              code: 0,
              stdout: "List of devices attached\nemulator-5554\tdevice\n",
              stderr: "",
            };
          }),
      );

      const booting = yield* Effect.forkChild(operations.boot(avd));
      yield* Deferred.await(bootStarted);
      yield* TestClock.adjust(Duration.seconds(178));
      yield* Deferred.await(bootPollReady);
      expect(healthCalls).toBe(0);

      yield* TestClock.adjust(Duration.millis(1_500));
      expect(healthCalls).toBe(0);
      yield* TestClock.adjust(Duration.millis(1_500));
      yield* Deferred.await(healthStarted);

      yield* TestClock.adjust(Duration.seconds(20));
      yield* TestClock.adjust(Duration.seconds(2));

      expect(yield* Fiber.join(booting)).toBe("emulator-5554");
      expect(warmed).toBe(true);
    }),
  );

  it.effect("boot: rejects host data that cannot be serialized before sending a request", () =>
    Effect.gen(function* () {
      const device = { ...avd };
      Reflect.set(device, "id", 1n);
      const operations = makeOps(
        HttpClient.make(() => Effect.die("An invalid payload must not reach the hub")),
        () => Effect.die("An invalid payload must not run adb"),
      );
      const failure = yield* operations.boot(device).pipe(Effect.flip);
      expect(failure).toMatchObject({ operation: "boot", reason: "invalid_payload" });
    }),
  );

  it.effect("boot: rejects a hub launch without inventing diagnostics", () =>
    Effect.gen(function* () {
      const operations = makeOps(
        HttpClient.make((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ ok: false }))),
        ),
        () => Effect.die("The rejected boot must not run adb"),
      );
      const failure = yield* operations.boot(avd).pipe(Effect.flip);
      expect(failure).toMatchObject({ reason: "launch_failed", deviceId: avd.id });
      expect(failure).not.toHaveProperty("diagnostics");
    }),
  );

  it.effect.each(["unexpected", "unreachable", "timeout"] as const)(
    "boot: keeps the booted emulator after %s stream health",
    (kind) =>
      Effect.gen(function* () {
        const health = yield* Deferred.make<void>();
        const checks: string[] = [];
        const operations = makeOps(
          HttpClient.make((request) =>
            Effect.gen(function* () {
              if (request.url.endsWith("/boot")) {
                return HttpClientResponse.fromWeb(
                  request,
                  Response.json({ ok: true, serial: "emulator-5554" }),
                );
              }
              yield* Deferred.succeed(health, undefined);
              if (kind === "timeout") return yield* Effect.never;
              if (kind === "unreachable") return yield* unreachable(request);
              return HttpClientResponse.fromWeb(
                request,
                new Response("not available", { status: 404 }),
              );
            }),
          ),
          (command, args, options) =>
            Effect.suspend(() => {
              checks.push([command, ...args].join(" "));
              return adbBooted(command, args, options);
            }),
        );
        const booting = yield* Effect.forkChild(operations.boot(avd));
        yield* Deferred.await(health);
        if (kind === "timeout") yield* TestClock.adjust(Duration.seconds(60));
        expect(yield* Fiber.join(booting)).toBe("emulator-5554");
        expect(checks).toEqual([
          "adb -s emulator-5554 shell getprop sys.boot_completed",
          ...(kind === "unexpected" ? [] : ["adb devices"]),
        ]);
      }),
  );

  it.effect.each([true, false])(
    "boot: reports an exit during a 503 stream response with decoded body %s",
    (decoded) =>
      Effect.gen(function* () {
        const firstCheck = yield* Deferred.make<void>();
        const checks: string[] = [];
        const operations = makeOps(
          HttpClient.make((request) =>
            Effect.sync(() =>
              HttpClientResponse.fromWeb(
                request,
                request.url.endsWith("/boot")
                  ? Response.json({ ok: true, serial: "emulator-5554" })
                  : decoded
                    ? Response.json({ ok: false, error: "scrcpy failed" }, { status: 503 })
                    : new Response("down", { status: 503 }),
              ),
            ),
          ),
          (command, args, options) =>
            Effect.gen(function* () {
              if (args.includes("sys.boot_completed"))
                return yield* adbBooted(command, args, options);
              checks.push([command, ...args].join(" "));
              yield* Deferred.succeed(firstCheck, undefined);
              return { code: 0, stdout: "List of devices attached\n", stderr: "" };
            }),
        );
        const booting = yield* Effect.forkChild(operations.boot(avd));
        yield* Deferred.await(firstCheck);
        yield* TestClock.adjust(Duration.millis(1_500));
        const error = yield* Fiber.join(booting).pipe(Effect.flip);
        expect(error).toMatchObject({
          _tag: "DeviceBootError",
          deviceId: avd.id,
          reason: "launch_failed",
          cause: decoded ? { ok: false, error: "scrcpy failed" } : { status: 503 },
        });
        expect(checks).toEqual(["adb devices", "adb devices"]);
      }),
  );

  const shellBootProbe = "adb -s emulator-5554 shell getprop sys.boot_completed";
  const wallClockCases = [
    { stage: "before boot completion polling", times: [0, 120_000], adb: [], booted: true },
    {
      stage: "before warm-up polling",
      times: [0, 0, 0, 60_000],
      adb: [shellBootProbe],
      booted: true,
    },
    {
      stage: "while confirming an exit",
      times: [0, 0, 0, 119_000, 119_000],
      adb: [shellBootProbe, "adb devices"],
      booted: false,
    },
  ];
  it.effect.each(wallClockCases)(
    "boot: stops polling when the deadline expires $stage",
    ({ times, adb, booted }) =>
      Effect.gen(function* () {
        const clock = yield* Clock.Clock;
        const reads = times.values();
        const checked: string[] = [];
        const httpCalls: string[] = [];
        const operations = makeOps(
          HttpClient.make((request) =>
            Effect.sync(() => {
              httpCalls.push(new URL(request.url).pathname);
              return HttpClientResponse.fromWeb(
                request,
                Response.json({ ok: true, serial: "emulator-5554" }),
              );
            }),
          ),
          (command, args) =>
            Effect.sync(() => {
              checked.push([command, ...args].join(" "));
              return {
                code: booted ? 0 : Number(args.includes("sys.boot_completed")),
                stdout: booted ? "1" : "",
                stderr: "",
              };
            }),
        );
        const result = yield* operations.boot(avd).pipe(
          Effect.provideService(Clock.Clock, {
            ...clock,
            currentTimeMillis: Effect.sync(() => {
              const reading = reads.next();
              if (reading.done) throw new Error("Boot read the clock after its last deadline");
              return reading.value;
            }),
          }),
        );
        expect(result).toBe("emulator-5554");
        expect(checked).toEqual(adb);
        expect(httpCalls).toEqual(["/api/devices/boot"]);
        expect(reads.next().done).toBe(true);
      }),
  );

  it.effect("boot: retries a 503 with an undecodable body while adb still lists the emulator", () =>
    Effect.gen(function* () {
      const unavailable = yield* Deferred.make<void>();
      let checks = 0;
      const operations = makeOps(
        HttpClient.make((request) =>
          Effect.gen(function* () {
            if (request.url.endsWith("/boot")) {
              return HttpClientResponse.fromWeb(
                request,
                Response.json({ ok: true, serial: "emulator-5554" }),
              );
            }
            if (++checks === 1) {
              yield* Deferred.succeed(unavailable, undefined);
              return HttpClientResponse.fromWeb(request, new Response("down", { status: 503 }));
            }
            return HttpClientResponse.fromWeb(request, Response.json({ ok: true }));
          }),
        ),
        adbBooted,
      );
      const booting = yield* Effect.forkChild(operations.boot(avd));
      yield* Deferred.await(unavailable);
      yield* TestClock.adjust(Duration.seconds(2));
      expect(yield* Fiber.join(booting)).toBe("emulator-5554");
      expect(checks).toBe(2);
    }),
  );

  it.effect("boot: does not retry stream health when a cooldown leaves too little time", () =>
    Effect.gen(function* () {
      const health = yield* Deferred.make<void>();
      const requests: string[] = [];
      const operations = makeOps(
        HttpClient.make((request) =>
          Effect.gen(function* () {
            const path = new URL(request.url).pathname;
            requests.push(path);
            if (path === "/api/devices/boot") {
              return HttpClientResponse.fromWeb(
                request,
                Response.json({ ok: true, serial: "emulator-5554" }),
              );
            }
            yield* Deferred.succeed(health, undefined);
            yield* Effect.sleep(Duration.seconds(54));
            return HttpClientResponse.fromWeb(
              request,
              Response.json({ ok: false, error: "cooling down after a failure" }, { status: 503 }),
            );
          }),
        ),
        adbBooted,
      );
      const booting = yield* Effect.forkChild(operations.boot(avd));
      yield* Deferred.await(health);
      yield* TestClock.adjust(Duration.seconds(54));
      expect(yield* Fiber.join(booting)).toBe("emulator-5554");
      expect(requests).toEqual(["/api/devices/boot", "/vendor/serve-emu/health"]);
    }),
  );

  it.effect("keeps retrying through a restarted serve-emu cooldown", () =>
    Effect.gen(function* () {
      let cooldownUntilMs = 2_000;
      let startupAttempts = 0;
      let warmed = false;
      const firstCooldown = yield* Deferred.make<void>();
      const operations = makeOps(
        HttpClient.make((request) =>
          Effect.gen(function* () {
            if (request.url.endsWith("/boot")) {
              return HttpClientResponse.fromWeb(
                request,
                Response.json({ ok: true, serial: "emulator-5554" }),
              );
            }
            const now = yield* Clock.currentTimeMillis;
            if (now < cooldownUntilMs) {
              yield* Deferred.succeed(firstCooldown, undefined);
              return HttpClientResponse.fromWeb(
                request,
                Response.json(
                  {
                    ok: false,
                    error: "serve-emu start for emulator-5554 is cooling down after a failure",
                  },
                  { status: 503 },
                ),
              );
            }
            startupAttempts++;
            if (startupAttempts === 1) {
              yield* Effect.sleep(Duration.seconds(2));
              cooldownUntilMs = (yield* Clock.currentTimeMillis) + 5_000;
              return HttpClientResponse.fromWeb(
                request,
                Response.json({ ok: false, error: "transient scrcpy failure" }, { status: 503 }),
              );
            }
            warmed = true;
            return HttpClientResponse.fromWeb(
              request,
              Response.json({ ok: true, status: "streaming" }),
            );
          }),
        ),
        adbBooted,
      );

      const booting = yield* Effect.forkChild(operations.boot(avd));
      yield* Deferred.await(firstCooldown);
      yield* TestClock.adjust(Duration.seconds(10));
      expect(yield* Fiber.join(booting)).toBe("emulator-5554");
      expect(warmed).toBe(true);
    }),
  );

  it.effect("skips readiness waits when the hub omits the emulator serial", () =>
    Effect.gen(function* () {
      let adbCalled = false;
      const operations = makeOps(
        HttpClient.make((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ ok: true }))),
        ),
        () => {
          adbCalled = true;
          return Effect.succeed({ code: 1, stdout: "", stderr: "" });
        },
      );
      expect(yield* operations.boot(avd)).toBe(avd.id);
      expect(adbCalled).toBe(false);
    }),
  );

  it.effect("still returns the booted serial when stream warm-up fails", () =>
    Effect.gen(function* () {
      const first503 = yield* Deferred.make<void>();
      const operations = makeOps(
        HttpClient.make((request) =>
          Effect.gen(function* () {
            if (request.url.endsWith("/boot")) {
              return HttpClientResponse.fromWeb(
                request,
                Response.json({ ok: true, serial: "emulator-5554" }),
              );
            }
            yield* Deferred.succeed(first503, undefined);
            return HttpClientResponse.fromWeb(
              request,
              Response.json({ ok: false, error: "encoder failed" }, { status: 503 }),
            );
          }),
        ),
        adbBooted,
      );
      const booting = yield* Effect.forkChild(operations.boot(avd));
      yield* Deferred.await(first503);
      yield* TestClock.adjust(Duration.seconds(2));
      expect(yield* Fiber.join(booting)).toBe("emulator-5554");
    }),
  );

  it.effect("still returns the booted serial when boot completion times out", () =>
    Effect.gen(function* () {
      const firstPoll = yield* Deferred.make<void>();
      const operations = makeOps(
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({ ok: true, serial: "emulator-5554" }),
            ),
          ),
        ),
        (command, args) =>
          Effect.gen(function* () {
            if (command === "adb" && args.includes("sys.boot_completed")) {
              yield* Deferred.succeed(firstPoll, undefined);
              return { code: 0, stdout: "0\n", stderr: "" };
            }
            throw new Error(`Unexpected command: ${command} ${args.join(" ")}`);
          }),
      );
      const booting = yield* Effect.forkChild(operations.boot(avd));
      yield* Deferred.await(firstPoll);
      yield* TestClock.adjust(Duration.minutes(2));
      expect(yield* Fiber.join(booting)).toBe("emulator-5554");
    }),
  );

  it.effect("tolerates a single transient adb omission", () =>
    Effect.gen(function* () {
      let adbDeviceChecks = 0;
      let getpropPolls = 0;
      const firstOmission = yield* Deferred.make<void>();
      const operations = makeOps(
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json(
                request.url.includes("/health")
                  ? { ok: true, status: "streaming" }
                  : { ok: true, serial: "emulator-5554" },
              ),
            ),
          ),
        ),
        (command, args) =>
          Effect.gen(function* () {
            if (command === "adb" && args.includes("sys.boot_completed")) {
              getpropPolls++;
              return getpropPolls === 1
                ? { code: 1, stdout: "", stderr: "adb: device 'emulator-5554' not found" }
                : { code: 0, stdout: "1\n", stderr: "" };
            }
            adbDeviceChecks++;
            if (adbDeviceChecks === 1) {
              yield* Deferred.succeed(firstOmission, undefined);
              return { code: 0, stdout: "List of devices attached\n", stderr: "" };
            }
            return {
              code: 0,
              stdout: "List of devices attached\nemulator-5554\tdevice\n",
              stderr: "",
            };
          }),
      );
      const booting = yield* Effect.forkChild(operations.boot(avd));
      yield* Deferred.await(firstOmission);
      yield* TestClock.adjust(Duration.millis(1_500));
      yield* TestClock.adjust(Duration.millis(1_500));
      expect(yield* Fiber.join(booting)).toBe("emulator-5554");
    }),
  );

  it.effect("stops a failed boot's emulator only once adb lists it", () =>
    Effect.gen(function* () {
      let registered = false;
      const shutdowns: string[] = [];
      const firstListing = yield* Deferred.make<void>();
      const operations = makeOps(
        HttpClient.make((request) =>
          Effect.gen(function* () {
            if (new URL(request.url).pathname === "/api/devices/shutdown") {
              if (request.body._tag !== "Uint8Array") throw new Error("Missing shutdown body");
              shutdowns.push(new TextDecoder().decode(request.body.body));
              return HttpClientResponse.fromWeb(request, Response.json({ ok: true }));
            }
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                ok: false,
                id: "emulator-5554",
                serial: "emulator-5554",
                error: `Failed while waiting for ${avd.id} to come online`,
              }),
            );
          }),
        ),
        () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(firstListing, undefined);
            return {
              code: 0,
              stdout: `List of devices attached\n${registered ? "emulator-5554\toffline\n" : ""}`,
              stderr: "",
            };
          }),
      );
      const booting = yield* Effect.forkChild(operations.boot(avd));
      const probed = yield* Effect.raceFirst(
        Deferred.await(firstListing).pipe(Effect.as(true)),
        Fiber.await(booting).pipe(Effect.as(false)),
      );
      expect(probed).toBe(true);
      yield* TestClock.adjust(Duration.millis(1_500));
      expect(shutdowns).toEqual([]);

      registered = true;
      yield* TestClock.adjust(Duration.millis(1_500));
      const error = yield* Effect.flip(Fiber.join(booting));
      expect(error._tag).toBe("DeviceBootError");
      expect(shutdowns.map((body) => Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))(body))).toEqual([
        { platform: "android", id: "emulator-5554" },
      ]);
    }),
  );

  it.effect.each([
    { name: "iOS device", device: { ...avd, platform: "ios" as const }, serial: "emulator-5554", error: "Failed to boot" },
    { name: "physical Android device", device: { ...avd, physical: true }, serial: "emulator-5554", error: "Failed to boot" },
    { name: "missing serial", device: avd, serial: undefined, error: "Failed to boot" },
    { name: "non-emulator serial", device: avd, serial: "usb-phone", error: "Failed to boot" },
    { name: "process already ended", device: avd, serial: "emulator-5554", error: "The emulator process for Medium_Phone_API_37.0 has terminated" },
  ])("boot: skips adb cleanup for $name", ({ device, serial, error }) =>
    Effect.gen(function* () {
      const requests: string[] = [];
      const operations = makeOps(
        HttpClient.make((request) => Effect.sync(() => {
          requests.push(new URL(request.url).pathname);
          return HttpClientResponse.fromWeb(request, Response.json({ ok: false, serial, error }));
        })),
        () => Effect.die("Unexpected adb probe"),
      );
      expect(yield* operations.boot(device).pipe(Effect.flip)).toMatchObject({
        _tag: "DeviceBootError", reason: "launch_failed", diagnostics: error,
      });
      expect(requests).toEqual(["/api/devices/boot"]);
    }),
  );

  it.effect("boot: preserves the rejection when the emulator never registers with adb", () =>
    Effect.gen(function* () {
      const requests: string[] = [];
      const firstListing = yield* Deferred.make<void>();
      const operations = makeOps(
        HttpClient.make((request) => Effect.sync(() => {
          requests.push(new URL(request.url).pathname);
          return HttpClientResponse.fromWeb(request, Response.json({ ok: false, serial: "emulator-5554", error: "adb timed out" }));
        })),
        () => Deferred.succeed(firstListing, undefined).pipe(
          Effect.as({ code: 1, stdout: "", stderr: "error: cannot connect to daemon" }),
        ),
      );
      const booting = yield* Effect.forkChild(operations.boot(avd));
      const probed = yield* Effect.raceFirst(
        Deferred.await(firstListing).pipe(Effect.as(true)),
        Fiber.await(booting).pipe(Effect.as(false)),
      );
      expect(probed).toBe(true);
      yield* TestClock.adjust("30 seconds");
      expect(yield* Fiber.join(booting).pipe(Effect.flip)).toMatchObject({
        _tag: "DeviceBootError", reason: "timeout", diagnostics: "adb timed out",
      });
      expect(requests).toEqual(["/api/devices/boot"]);
    }),
  );

  it.effect("boot: preserves the rejection when adb sees the emulator but shutdown fails", () =>
    Effect.gen(function* () {
      const requests: string[] = [];
      const operations = makeOps(
        HttpClient.make((request) => Effect.sync(() => {
          const path = new URL(request.url).pathname;
          requests.push(path);
          return HttpClientResponse.fromWeb(request, Response.json(
            path === "/api/devices/boot"
              ? { ok: false, serial: "emulator-5554" }
              : { ok: false, error: "Shutdown rejected" },
          ));
        })),
        adbBooted,
      );
      expect(yield* operations.boot(avd).pipe(Effect.flip)).toMatchObject({
        _tag: "DeviceBootError", reason: "launch_failed",
      });
      expect(requests).toEqual(["/api/devices/boot", "/api/devices/shutdown"]);
    }),
  );

  it.effect("fails with launch_failed after a confirmed emulator exit", () =>
    Effect.gen(function* () {
      const firstOmission = yield* Deferred.make<void>();
      const operations = makeOps(
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({ ok: true, serial: "emulator-5554" }),
            ),
          ),
        ),
        (command, args) =>
          Effect.gen(function* () {
            if (command === "adb" && args.includes("sys.boot_completed")) {
              return { code: 1, stdout: "", stderr: "adb: device 'emulator-5554' not found" };
            }
            yield* Deferred.succeed(firstOmission, undefined);
            return { code: 0, stdout: "List of devices attached\n", stderr: "" };
          }),
      );
      const booting = yield* Effect.forkChild(operations.boot(avd));
      yield* Deferred.await(firstOmission);
      yield* TestClock.adjust(Duration.millis(1_500));
      const error = yield* Effect.flip(Fiber.join(booting));
      expect(error).toMatchObject({
        _tag: "DeviceBootError",
        deviceId: avd.id,
        reason: "launch_failed",
      });
    }),
  );

  it.effect("confirms an emulator exit inside the 60 s warm-up budget when /health hangs", () =>
    Effect.gen(function* () {
      const healthStarted = yield* Deferred.make<void>();
      const firstExitCheck = yield* Deferred.make<void>();
      let adbChecks = 0;
      const operations = makeOps(
        HttpClient.make((request) =>
          Effect.gen(function* () {
            if (request.url.endsWith("/boot")) {
              return HttpClientResponse.fromWeb(
                request,
                Response.json({ ok: true, serial: "emulator-5554" }),
              );
            }
            yield* Deferred.succeed(healthStarted, undefined);
            return yield* Effect.never;
          }),
        ),
        (command, args, options) =>
          Effect.gen(function* () {
            if (command === "adb" && args.includes("sys.boot_completed")) {
              return { code: 0, stdout: "1\n", stderr: "" };
            }
            adbChecks++;
            if (adbChecks === 1) yield* Deferred.succeed(firstExitCheck, undefined);
            yield* Effect.sleep(Duration.millis(Math.max(0, (options?.timeoutMs ?? 0) - 100)));
            return { code: 0, stdout: "List of devices attached\n", stderr: "" };
          }),
      );

      const startedAt = yield* Clock.currentTimeMillis;
      const booting = yield* Effect.forkChild(operations.boot(avd));
      yield* Deferred.await(healthStarted);
      yield* TestClock.adjust(Duration.millis(54_500));
      yield* Deferred.await(firstExitCheck);
      yield* TestClock.adjust(Duration.millis(5_500));
      const error = yield* Effect.flip(Fiber.join(booting));
      const elapsedMs = (yield* Clock.currentTimeMillis) - startedAt;
      expect(adbChecks).toBe(2);
      expect(elapsedMs).toBeLessThanOrEqual(60_000);
      expect(error).toMatchObject({
        _tag: "DeviceBootError",
        deviceId: avd.id,
        reason: "launch_failed",
      });
    }),
  );
});
