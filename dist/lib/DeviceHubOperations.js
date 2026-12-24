import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

                                                                                     
import {
  DeviceBootError,
                    
  DeviceOperationError,
                      
} from "./schemas.js";

const STREAM_ATTACH_TIMEOUT = Duration.minutes(3);
const HUB_BOOT_REQUEST_TIMEOUT = Duration.minutes(4);
const IOS_HUB_BOOT_REQUEST_TIMEOUT = Duration.seconds(130);
const ANDROID_BOOT_COMPLETED_TIMEOUT = Duration.minutes(2);
const ANDROID_BOOT_POLL_INTERVAL = Duration.millis(1_500);
const ANDROID_BOOT_WARMUP_TIMEOUT = Duration.seconds(60);
const ANDROID_STREAM_POLL_INTERVAL = Duration.seconds(2);
const ANDROID_MAX_WARMUP_FAILURES = 2;
const ANDROID_EXIT_PROBE_TIMEOUT = Duration.seconds(2);
const ANDROID_EXIT_CONFIRM_RESERVE_MS =
  Duration.toMillis(ANDROID_EXIT_PROBE_TIMEOUT) * 2 + Duration.toMillis(ANDROID_BOOT_POLL_INTERVAL);
const SERVE_EMU_COOLING_DOWN = /cooling down after a failure/i;
const EMULATOR_SERIAL = /^emulator-\d+$/;
const SCREENSHOT_TIMEOUT = Duration.seconds(20);
// The hub's Android shutdown waits up to 30 s for the emulator to leave adb after the kill.
const ANDROID_SHUTDOWN_TIMEOUT = Duration.seconds(45);
const ADB_DEVICES_TIMEOUT = Duration.seconds(10);
const ANDROID_SPAWN_REGISTER_TIMEOUT = Duration.seconds(30);
// Let the hub's 30 s simctl timeout report its cause first.
const LIST_TIMEOUT_SECONDS = 40;
// expo-device-hub 0.19.1 reports a failed simulator listing only as text; its error ids are hashes.
const SIMULATOR_LIST_FAILED =
  /^\[apple-utils\] (?:Failed to (?:run `xcrun simctl list devices|parse JSON output:|list devices:)|`xcrun simctl list devices --json` did not respond within )/;
// The hub passes numeric display IDs that Xcode 26 rejects; iOS 27 needs them for multiple displays.
// expo-device-hub 0.22.1 returns no Android devices when avdmanager fails, before it runs adb.
const AVDMANAGER_LIST_FAILED = "[android-utils] Failed to run `avdmanager list avd`";
const HUB_EMULATOR_PROCESS_ENDED = "The emulator process for ";
const GETPROP_LINE = /^\[([^\]]+)\]: \[(.*)\]$/;
const DEFAULT_DISPLAY_SCREENSHOT = `f=$(mktemp -t t3-screenshot) || exit 1
trap 'rm -f "$f"' 0
xcrun simctl io "$1" screenshot --type=png "$f" >/dev/null && base64 -i "$f"`;

const HubDevice = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  version: Schema.String,
  platform: Schema.Literals(["ios", "android"]),
  booted: Schema.Boolean,
  physical: Schema.Boolean,
});
const HubDeviceList = Schema.Struct({
  simulators: Schema.Array(HubDevice),
  emulators: Schema.Array(HubDevice),
  errors: Schema.optional(
    Schema.Array(Schema.Struct({ message: Schema.String, error: Schema.optional(Schema.String) })),
  ),
});
const HubActionResult = Schema.Struct({
  ok: Schema.Boolean,
  id: Schema.optional(Schema.String),
  serial: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
  errors: Schema.optional(
    Schema.Array(Schema.Struct({ message: Schema.String, error: Schema.optional(Schema.String) })),
  ),
});
const ServeEmuHealth = Schema.Struct({
  ok: Schema.Boolean,
  status: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
});

// Hub diagnostics can carry a whole stderr dump.
const boundDiagnostics = (text        ) =>
  text.length > 2_000 ? `${text.slice(0, 1_999).replace(/[\uD800-\uDBFF]$/u, "")}…` : text;

// The hub's `error` is a util.inspect of Node's exec error; the stack and the
// inspected fields follow the first frame, so keep the lines before it.
const errorHead = (error        ) => {
  const lines = error.split(/\r?\n/);
  const firstFrame = lines.findIndex((line) => /^\s+at /.test(line));
  return (firstFrame === -1 ? lines : lines.slice(0, firstFrame))
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ");
};

const vendorPrefix = (platform                ) =>
  platform === "ios" ? "/vendor/serve-sim" : "/vendor/serve-emu";

                   
                                
                          
                                      
                                       
                                       
                                                                                   
                                                                                                 
                                                  
  

const makeHubTransport = (options            ) => {
  const { origin } = options;
  const { token } = options;
  const httpClient = (
    token === undefined
      ? options.http
      : options.http.pipe(HttpClient.mapRequest(HttpClientRequest.bearerToken(token)))
  ).pipe(HttpClient.withScope);

  const fetchJson = Effect.fn("DeviceHubOperations.fetchJson")(function*       (
    request                                     ,
    schema                    ,
  ) {
    return yield* httpClient
      .execute(request)
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
        Effect.scoped,
      );
  });

  const hubJson =       (
    request                                     ,
    schema                    ,
    operation        ,
    timeout                 = Duration.seconds(15),
  ) =>
    fetchJson(request, schema).pipe(
      Effect.timeout(timeout),
      Effect.mapError(
        (cause) => new DeviceOperationError({ operation, reason: "request_failed", cause }),
      ),
    );

  const postJson = (path        , body                        , operation        ) =>
    HttpClientRequest.post(`${origin}${path}`).pipe(
      HttpClientRequest.bodyJson(body),
      Effect.mapError(
        (cause) => new DeviceOperationError({ operation, reason: "invalid_payload", cause }),
      ),
    );

  // Booting alone does not attach a serve-sim helper; the grid start does both
  // and is idempotent for a booted simulator.
  const attachIosStream = (udid        , operation        ) =>
    postJson(`${vendorPrefix("ios")}/grid/api/start`, { udid }, operation).pipe(
      Effect.flatMap((request) => hubJson(request, HubActionResult, "attach stream", STREAM_ATTACH_TIMEOUT)),
    );

  return { httpClient, fetchJson, hubJson, postJson, attachIosStream };
};

                                                        

                                            
                                                            

const describeAdbDevice = (
  serial        ,
  props                             ,
  emulator         ,
  avdName                    ,
)             => {
  const model = props.get("ro.product.model");
  const manufacturer = props.get("ro.product.manufacturer");
  const release = props.get("ro.build.version.release");
  return {
    id: serial,
    name: emulator
      ? (avdName ?? serial)
      : model
        ? [manufacturer, model].filter(Boolean).join(" ")
        : serial,
    platform: "android",
    version: release ? `Android ${/^\d+$/.test(release) ? `${release}.0` : release}` : "Android",
    booted: true,
    physical: !emulator,
  };
};

const readAdbDevice = (run                   , serial        ) =>
  Effect.gen(function* () {
    const getprop = yield* run("adb", ["-s", serial, "shell", "getprop"]);
    const props = new Map(
      getprop.stdout.split(/\r?\n/).flatMap((line) => {
        const match = GETPROP_LINE.exec(line.trim());
        return match ? [[match[1] , match[2] ]         ] : [];
      }),
    );
    const emulator = props.get("ro.kernel.qemu") === "1" || props.get("ro.boot.qemu") === "1";
    const avdName = emulator
      ? (yield* run("adb", ["-s", serial, "emu", "avd", "name"])).stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find((line) => line && line !== "OK" && !line.startsWith("KO"))
      : undefined;
    return describeAdbDevice(serial, props, emulator, avdName);
  });

const listAdbDevices = (run                   ) =>
  Effect.gen(function* () {
    const listed = yield* run("adb", ["devices", "-l"]);
    if (listed.code !== 0) return undefined;
    const serials = listed.stdout
      .split(/\r?\n/)
      .map((line) => line.trim().split(/\s+/))
      .flatMap(([serial, state]) => (serial && state === "device" ? [serial] : []));
    return yield* Effect.forEach(serials, (serial) => readAdbDevice(run, serial));
  });

const listingWarnings = (
  errors                       ,
  androidAvailable         ,
  avdsAvailable         ,
) =>
  errors.filter((error) => {
    if (!androidAvailable && error.message.startsWith("[android-utils] ")) return false;
    if (!avdsAvailable && error.message.startsWith(AVDMANAGER_LIST_FAILED)) return false;
    return !(
      error.message.startsWith("[apple-utils] Failed to read CoreSimulator plist at ") &&
      /\/CoreSimulator\/Devices\/[^/]+\/device\.plist:$/.test(error.message) &&
      /(?:^Error:\s*ENOENT:|\bcode:\s*['"]ENOENT['"])/.test(error.error ?? "")
    );
  });

const recoverAdbListing = (
  run                   ,
  hubList            ,
  androidAvailable         ,
  devices              ,
  details          ,
) =>
  Effect.gen(function* () {
    if (
      !androidAvailable ||
      !hubList.errors?.some((error) => error.message.startsWith(AVDMANAGER_LIST_FAILED))
    )
      return false;
    const adbDevices = yield* listAdbDevices(run);
    if (adbDevices === undefined) {
      details.push("Could not list Android devices (adb devices -l).");
      return true;
    }
    devices.push(...adbDevices);
    return false;
  });

const appendAvds = (run                   , devices              , details          ) =>
  Effect.gen(function* () {
    const avds = yield* run("emulator", ["-list-avds"]);
    if (avds.code !== 0) {
      details.push(
        `Could not list Android virtual devices (emulator -list-avds, exit code ${avds.code}). Discovered devices remain available.`,
      );
      return true;
    }
    for (const name of avds.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)) {
      if (!devices.some((device) => device.platform === "android" && device.name === name)) {
        devices.push({
          id: name,
          name,
          platform: "android",
          version: "Android",
          booted: false,
          physical: false,
        });
      }
    }
    return false;
  });

const SimctlDevices = Schema.fromJsonString(
  Schema.Struct({
    devices: Schema.Record(
      Schema.String,
      Schema.Array(
        Schema.Struct({
          udid: Schema.String,
          name: Schema.String,
          state: Schema.String,
          isAvailable: Schema.optional(Schema.Boolean),
        }),
      ),
    ),
  }),
);

const listSimulators = (run                   ) =>
  run("xcrun", ["simctl", "list", "devices", "--json"]).pipe(
    Effect.flatMap(({ code, stdout }) =>
      code === 0
        ? Schema.decodeEffect(SimctlDevices)(stdout).pipe(Effect.option)
        : Effect.succeedNone,
    ),
    Effect.map(
      Option.map(({ devices }) =>
        Object.entries(devices).flatMap(([runtime, simulators]) => {
          const version = /\.SimRuntime\.iOS-(.+)$/.exec(runtime)?.[1];
          return version === undefined
            ? []
            : simulators
                .filter((simulator) => simulator.isAvailable === true)
                .map((simulator)             => ({
                  id: simulator.udid,
                  name: simulator.name,
                  platform: "ios",
                  version: `iOS ${version.replaceAll("-", ".")}`,
                  booted: simulator.state === "Booted",
                  physical: false,
                }));
        }),
      ),
    ),
  );

const listingDiagnostics = (
  hubList            ,
  androidAvailable         ,
  avdsAvailable         ,
) => {
  const warnings = listingWarnings(hubList.errors ?? [], androidAvailable, avdsAvailable);
  const details = warnings.map((error) => {
    const head = errorHead(error.error ?? "");
    return boundDiagnostics(head ? `${error.message} ${head}` : error.message);
  });
  const simulatorsUnlisted =
    hubList.simulators.length === 0 &&
    (hubList.errors ?? []).some((error) => SIMULATOR_LIST_FAILED.test(error.message));
  return { details, ...(simulatorsUnlisted ? { incompletePlatforms: ["ios"]          } : {}) };
};

const makeList = (options            , { fetchJson }              ) => {
  const { origin, run } = options;
  const list                           = Effect.gen(function* () {
    const iosAvailable = yield* options.platformAvailable("ios");
    const [listed, simulators] = yield* Effect.all(
      [
        fetchJson(HttpClientRequest.get(`${origin}/api/devices`), HubDeviceList).pipe(
          Effect.mapError(
            (cause) =>
              new DeviceOperationError({ operation: "list", reason: "request_failed", cause }),
          ),
          Effect.timeoutOption(Duration.seconds(LIST_TIMEOUT_SECONDS)),
        ),
        iosAvailable
          ? listSimulators(run).pipe(
              Effect.timeoutOption(Duration.seconds(LIST_TIMEOUT_SECONDS)),
              Effect.map(Option.flatten),
            )
          : Effect.succeedNone,
      ],
      { concurrency: "unbounded" },
    );
    if (Option.isNone(listed)) {
      return {
        devices: [],
        detail: `The device hub did not answer within ${LIST_TIMEOUT_SECONDS} seconds.`,
        incompletePlatforms: yield* Effect.filter(["ios", "android"]         , (platform) =>
          options.platformAvailable(platform),
        ),
      };
    }
    const hubList = listed.value;
    const devices                    = [...hubList.simulators, ...hubList.emulators];
    const androidAvailable = yield* options.platformAvailable("android");
    const avdsAvailable =
      androidAvailable && (yield* options.avdsAvailable ?? Effect.succeed(true));
    const { details, ...incomplete } = listingDiagnostics(hubList, androidAvailable, avdsAvailable);
    if (iosAvailable && incomplete.incompletePlatforms === undefined) {
      if (Option.isNone(simulators)) {
        details.push(
          "Could not list never-booted simulators (xcrun simctl list devices). Discovered devices remain available.",
        );
      } else {
        const known = new Set(devices.map((device) => device.id));
        devices.push(...simulators.value.filter((simulator) => !known.has(simulator.id)));
      }
    }
    const adbIncomplete = yield* recoverAdbListing(
      run,
      hubList,
      androidAvailable,
      devices,
      details,
    );
    const avdIncomplete = avdsAvailable ? yield* appendAvds(run, devices, details) : false;
    const androidDiscoveryIncomplete = adbIncomplete || avdIncomplete;
    return {
      devices,
      detail: details.join("\n") || undefined,
      androidDiscoveryIncomplete,
      ...incomplete,
    };
  }).pipe(Effect.withSpan("DeviceHubOperations.list"));

  return list;
};

const adbListsSerial = (run                   , serial        , timeoutMs        ) =>
  run("adb", ["devices"], { timeoutMs }).pipe(
    Effect.map(({ code, stdout }) =>
      code === 0
        ? stdout.split(/\r?\n/).some((line) => line.trim().split(/\s+/)[0] === serial)
        : undefined,
    ),
  );

const emulatorExited = (
  run                   ,
  serial        ,
  timeoutMs = Duration.toMillis(ADB_DEVICES_TIMEOUT),
) =>
  EMULATOR_SERIAL.test(serial) && timeoutMs > 0
    ? adbListsSerial(run, serial, timeoutMs).pipe(Effect.map((listed) => listed === false))
    : Effect.succeed(false);

const streamHealthStatus = (status        , body                                        ) => {
  if (
    status >= 200 &&
    status < 300 &&
    body !== undefined &&
    body.ok &&
    (body.status === undefined || body.status === "streaming")
  )
    return "ready";
  return status === 503 ? "retry" : "unexpected";
};

const makeBoot = (
  options            ,
  { httpClient, postJson, hubJson, attachIosStream }              ,
  shutdown                              ,
) => {
  const { hostId, origin, run } = options;
  const waitForEmulatorListed = Effect.fn("DeviceHubOperations.waitForEmulatorListed")(function* (
    serial        ,
  ) {
    const deadlineMs =
      (yield* Clock.currentTimeMillis) + Duration.toMillis(ANDROID_SPAWN_REGISTER_TIMEOUT);
    while (true) {
      if (yield* adbListsSerial(run, serial, Duration.toMillis(ANDROID_EXIT_PROBE_TIMEOUT))) return true;
      if ((yield* Clock.currentTimeMillis) >= deadlineMs) return false;
      yield* Effect.sleep(ANDROID_BOOT_POLL_INTERVAL);
    }
  });

  const emulatorExitedDuringBoot = (
    device            ,
    serial        ,
    stage        ,
    cause         ,
  ) =>
    new DeviceBootError({
      hostId,
      deviceId: device.id,
      reason: "launch_failed",
      diagnostics: boundDiagnostics(
        `The emulator process for "${device.name}" (${serial}) exited ${stage}.`,
      ),
      cause,
    });

  const confirmEmulatorExited = Effect.fn("DeviceHubOperations.confirmEmulatorExited")(function* (
    serial        ,
    deadlineMs        ,
  ) {
    const probeTimeoutMs = Duration.toMillis(ANDROID_EXIT_PROBE_TIMEOUT);
    const firstBudgetMs = Math.min(probeTimeoutMs, deadlineMs - (yield* Clock.currentTimeMillis));
    if (!(yield* emulatorExited(run, serial, firstBudgetMs))) return false;
    if (
      deadlineMs - (yield* Clock.currentTimeMillis) <=
      Duration.toMillis(ANDROID_BOOT_POLL_INTERVAL)
    ) {
      return false;
    }
    yield* Effect.sleep(ANDROID_BOOT_POLL_INTERVAL);
    const secondBudgetMs = Math.min(probeTimeoutMs, deadlineMs - (yield* Clock.currentTimeMillis));
    return yield* emulatorExited(run, serial, secondBudgetMs);
  });

  function* waitForAndroidBootCompletedProgram(
    device            ,
    serial        ,
    deadlineMs        ,
  ) {
    const probeDeadlineMs = deadlineMs - ANDROID_EXIT_CONFIRM_RESERVE_MS;
    while (true) {
      const remainingMs = probeDeadlineMs - (yield* Clock.currentTimeMillis);
      if (remainingMs <= 0) {
        yield* Effect.logWarning("Timed out waiting for Android boot completion", {
          hostId,
          serial,
        });
        return false;
      }
      const probe = yield* run("adb", ["-s", serial, "shell", "getprop", "sys.boot_completed"], {
        timeoutMs: Math.min(Duration.toMillis(ADB_DEVICES_TIMEOUT), remainingMs),
      });
      if (probe.code === 0 && probe.stdout.trim() === "1") return true;
      if (probe.code !== 0 && (yield* confirmEmulatorExited(serial, deadlineMs))) {
        return yield* emulatorExitedDuringBoot(device, serial, "before finishing boot", probe);
      }
      if (
        probeDeadlineMs - (yield* Clock.currentTimeMillis) <=
        Duration.toMillis(ANDROID_BOOT_POLL_INTERVAL)
      ) {
        yield* Effect.logWarning("Timed out waiting for Android boot completion", {
          hostId,
          serial,
        });
        return false;
      }
      yield* Effect.sleep(ANDROID_BOOT_POLL_INTERVAL);
    }
  }
  const waitForAndroidBootCompleted = Effect.fn("DeviceHubOperations.waitForAndroidBootCompleted")(
    waitForAndroidBootCompletedProgram,
  );

  const probeAndroidStream = (
    device            ,
    serial        ,
    deadlineMs        ,
    remainingMs        ,
  ) =>
    Effect.gen(function* () {
      const attempt = yield* httpClient
        .execute(
          HttpClientRequest.get(
            `${origin}${vendorPrefix("android")}/health?device=${encodeURIComponent(serial)}`,
          ),
        )
        .pipe(
          Effect.flatMap((res) =>
            HttpClientResponse.schemaBodyJson(ServeEmuHealth)(res).pipe(
              Effect.option,
              Effect.map((body) => ({ status: res.status, body })),
            ),
          ),
          Effect.scoped,
          Effect.timeout(Duration.millis(remainingMs)),
          Effect.result,
        );
      if (attempt._tag === "Failure") {
        if (yield* confirmEmulatorExited(serial, deadlineMs)) {
          return yield* emulatorExitedDuringBoot(
            device,
            serial,
            "during stream warm-up",
            attempt.failure,
          );
        }
        yield* Effect.logWarning("Android stream warm-up request failed", {
          hostId,
          serial,
          reason: Cause.isTimeoutError(attempt.failure) ? "timeout" : "request_failed",
        });
        return undefined;
      }
      const response = attempt.success;
      const body = Option.getOrUndefined(response.body);
      const status = streamHealthStatus(response.status, body);
      if (status === "ready") return undefined;
      if (status === "unexpected") {
        yield* Effect.logWarning("Android stream warm-up returned an unexpected response", {
          hostId,
          serial,
          status: response.status,
        });
        return undefined;
      }
      if (yield* confirmEmulatorExited(serial, deadlineMs)) {
        return yield* emulatorExitedDuringBoot(
          device,
          serial,
          "during stream warm-up",
          body ?? { status: response.status },
        );
      }
      return {
        coolingDown: SERVE_EMU_COOLING_DOWN.test(body?.error ?? ""),
        status: response.status,
      };
    });

  function* warmAndroidStreamProgram(device            , serial        , deadlineMs        ) {
    const probeDeadlineMs = deadlineMs - ANDROID_EXIT_CONFIRM_RESERVE_MS;
    let startupFailures = 0;
    while (true) {
      const remainingMs = probeDeadlineMs - (yield* Clock.currentTimeMillis);
      if (remainingMs <= 0) {
        yield* Effect.logWarning("Android stream warm-up timed out", { hostId, serial });
        return;
      }
      const retry = yield* probeAndroidStream(device, serial, deadlineMs, remainingMs);
      if (retry === undefined) return;
      const { coolingDown, status } = retry;
      if (!coolingDown && ++startupFailures >= ANDROID_MAX_WARMUP_FAILURES) {
        yield* Effect.logWarning("Android stream warm-up did not become ready", {
          hostId,
          serial,
          status,
        });
        return;
      }
      if (
        probeDeadlineMs - (yield* Clock.currentTimeMillis) <=
        Duration.toMillis(ANDROID_STREAM_POLL_INTERVAL)
      ) {
        yield* Effect.logWarning("Android stream warm-up timed out", { hostId, serial });
        return;
      }
      yield* Effect.sleep(ANDROID_STREAM_POLL_INTERVAL);
    }
  }
  const warmAndroidStream = Effect.fn("DeviceHubOperations.warmAndroidStream")(
    warmAndroidStreamProgram,
  );

  const rejectedBoot = (
    device            ,
    result                             ,
  )                  => {
    // Keep the hub's launch command and nested failure available to agents for recovery.
    const diagnostics = [
      result.error,
      ...(result.errors ?? []).flatMap((error) => [error.message, error.error]),
    ]
      .filter((text) => text?.trim())
      .join("\n\n");
    return new DeviceBootError({
      hostId,
      deviceId: device.id,
      reason: /insufficient.*(?:disk|space)|not enough.*(?:disk|space)|no space left/i.test(
        diagnostics,
      )
        ? "disk_space"
        : /timed? out|timeout|did not respond within/i.test(diagnostics)
          ? "timeout"
          : "launch_failed",
      ...(diagnostics ? { diagnostics: boundDiagnostics(diagnostics) } : {}),
      cause: result,
    });
  };

  function* bootDevice(device            ) {
    const isIos = device.platform === "ios";
    const result = yield* postJson(
      "/api/devices/boot",
      { platform: device.platform, id: device.id, name: device.name },
      "boot",
    ).pipe(
      Effect.flatMap((request) =>
        hubJson(
          request,
          HubActionResult,
          "boot",
          isIos ? IOS_HUB_BOOT_REQUEST_TIMEOUT : HUB_BOOT_REQUEST_TIMEOUT,
        ),
      ),
      Effect.catchIf(
        (error) => isIos && error.operation === "boot" && Cause.isTimeoutError(error.cause),
        (error) =>
          Effect.fail(
            new DeviceBootError({
              hostId,
              deviceId: device.id,
              reason: "timeout",
              diagnostics: `The device hub did not respond within ${Duration.toSeconds(IOS_HUB_BOOT_REQUEST_TIMEOUT)} seconds while booting the iOS simulator. CoreSimulatorService may need restarting.`,
              cause: error.cause,
            }),
          ),
      ),
    );
    if (!result.ok) {
    if (
      device.platform === "android" &&
      !device.physical &&
      result.serial &&
      EMULATOR_SERIAL.test(result.serial) &&
      !result.error?.startsWith(HUB_EMULATOR_PROCESS_ENDED)
    ) {
      const serial = result.serial;
      yield* waitForEmulatorListed(serial).pipe(
        Effect.flatMap((listed) =>
          listed
            ? shutdown({ ...device, id: serial })
            : Effect.logWarning("The emulator a failed boot spawned never reached adb", {
                hostId,
                serial,
              }),
        ),
        Effect.catch((cause) =>
          Effect.logWarning("Failed to stop the emulator a failed boot left running", {
            hostId,
            serial,
            cause,
          }),
        ),
      );
    }
      return yield* rejectedBoot(device, result);
    }
    const bootedId = result.serial ?? result.id ?? device.id;
    if (device.platform === "ios") {
      yield* attachIosStream(device.id, "boot");
    } else if (
      device.platform === "android" &&
      !device.physical &&
      EMULATOR_SERIAL.test(bootedId)
    ) {
      const bootDeadlineMs =
        (yield* Clock.currentTimeMillis) + Duration.toMillis(ANDROID_BOOT_COMPLETED_TIMEOUT);
      const bootCompleted = yield* waitForAndroidBootCompleted(device, bootedId, bootDeadlineMs);
      if (bootCompleted) {
        const warmupDeadlineMs =
          (yield* Clock.currentTimeMillis) + Duration.toMillis(ANDROID_BOOT_WARMUP_TIMEOUT);
        yield* warmAndroidStream(device, bootedId, warmupDeadlineMs);
      }
    }
    return bootedId;
  }

  return Effect.fn("DeviceHubOperations.boot")(bootDevice);
};

const makeShutdown = (
  { run }            ,
  { postJson, hubJson }              ,
  list                          ,
) => {
  const shutdown                               = Effect.fn("DeviceHubOperations.shutdown")(
    function* (device) {
      const postShutdown = (path        , body                        , timeout                 ) =>
        postJson(path, body, "shutdown").pipe(
          Effect.flatMap((request) => hubJson(request, HubActionResult, "shutdown", timeout)),
          Effect.flatMap((result) =>
            result.ok
              ? Effect.void
              : Effect.fail(
                  new DeviceOperationError({
                    operation: "shutdown",
                    reason: "hub_rejected",
                    cause: result,
                  }),
                ),
          ),
        );
      // serve-sim's shutdown closes its in-process capture session before it
      // runs `simctl shutdown`; the hub's generic shutdown can leave that
      // session cached across a reboot. serve-sim runs simctl bare, though, so
      // a simulator that is already off fails there.
      yield* device.platform === "ios"
        ? postShutdown(`${vendorPrefix("ios")}/grid/api/shutdown`, { udid: device.id }).pipe(
            Effect.catch((cause) =>
              list.pipe(
                Effect.flatMap(({ devices }) =>
                  devices.find((candidate) => candidate.id === device.id)?.booted === false
                    ? Effect.logInfo("iOS simulator was already shut down", { deviceId: device.id })
                    : Effect.fail(cause),
                ),
              ),
            ),
          )
        : postShutdown(
            "/api/devices/shutdown",
            { platform: device.platform, id: device.id },
            ANDROID_SHUTDOWN_TIMEOUT,
          ).pipe(
            Effect.catch((cause) =>
              emulatorExited(run, device.id).pipe(
                Effect.flatMap((exited) =>
                  exited
                    ? Effect.logInfo("Android emulator has exited", {
                        deviceId: device.id,
                      })
                    : Effect.fail(cause),
                ),
              ),
            ),
          );
    },
  );

  return shutdown;
};

const makeScreenshot = ({ origin, run }            , { httpClient }              ) => {
  const defaultDisplayScreenshot = Effect.fn("DeviceHubOperations.defaultDisplayScreenshot")(
    function* (udid        ) {
      const capture = yield* run("sh", ["-c", DEFAULT_DISPLAY_SCREENSHOT, "sh", udid], {
        timeoutMs: Duration.toMillis(SCREENSHOT_TIMEOUT),
        maxOutputBytes: 64 * 1024 * 1024,
      });
      if (capture.code !== 0) {
        return yield* new DeviceOperationError({
          operation: "screenshot",
          reason: "command_failed",
          exitCode: capture.code,
          cause: capture.stderr.trim(),
        });
      }
      return new Uint8Array(Buffer.from(capture.stdout, "base64"));
    },
  );

  const screenshot                                 = (device) =>
    httpClient
      .execute(
        HttpClientRequest.post(
          `${origin}${vendorPrefix(device.platform)}/api/screenshot?device=${encodeURIComponent(device.id)}`,
        ),
      )
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.arrayBuffer),
        Effect.map((buffer) => new Uint8Array(buffer)),
        Effect.scoped,
        Effect.timeout(SCREENSHOT_TIMEOUT),
        Effect.mapError(
          (cause) =>
            new DeviceOperationError({
              operation: "screenshot",
              reason:
                HttpClientError.isHttpClientError(cause) && cause.reason._tag === "StatusCodeError"
                  ? "hub_rejected"
                  : "request_failed",
              cause,
            }),
        ),
        Effect.catchIf(
          (error) =>
            device.platform === "ios" &&
            Number(/^iOS (\d+)/.exec(device.version)?.[1]) <= 26 &&
            error.reason === "hub_rejected",
          () => defaultDisplayScreenshot(device.id),
        ),
        Effect.withSpan("DeviceHubOperations.screenshot"),
      );

  return screenshot;
};

/** Device operations for a host that runs expo-device-hub at `origin`. */
export const makeDeviceHubOperations = (options            )                   => {
  const transport = makeHubTransport(options);
  const { attachIosStream } = transport;
  const list = makeList(options, transport);
  const shutdown = makeShutdown(options, transport, list);
  const attach                             = (device) =>
    device.platform === "ios"
      ? attachIosStream(device.id, "open").pipe(Effect.asVoid)
      : Effect.void;

  return {
    list,
    boot: makeBoot(options, transport, shutdown),
    attach,
    shutdown,
    screenshot: makeScreenshot(options, transport),
    // serve-sim's start boots a simulator that is off and waits for its boot to finish.
    fixedIdPlatforms: ["ios"]         ,
  };
};
