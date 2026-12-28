import * as HostProcess from "./internal/HostProcess.ts";
import { deviceRuntime, nodePath } from "./internal/HostProcess.test-support.ts";
import { ThreadId } from "./baseSchemas.ts";
import { DeviceCaller } from "./DeviceCaller.ts";
import { layerSettings } from "./DeviceEnvironment.test-support.ts";
import type * as DeviceHost from "./DeviceHost.ts";
import * as DeviceService from "./DeviceService.ts";
import { DeviceId, DeviceOperationError, type DeviceHostSummary } from "./schemas.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "@effect/vitest";

import { agentDeviceQuickStart, handlers, pngDimensions, resolveHostId } from "./handlers.ts";

const device = {
  hostId: "local",
  id: "ABCD-1234",
  platform: "ios" as const,
  name: "iPhone 17 Pro",
  version: "iOS 27.0",
  booted: true,
  physical: false,
};

const hosts = [
  { id: "local", label: "This machine" },
  { id: "0dc4f37b-5e0a-4f4c-9a51-0c6b8e8a1f2d", label: "oliverMac" },
  { id: "mini-1", label: "Mac mini" },
  { id: "mini-2", label: "Mac mini" },
].map((host): DeviceHostSummary => ({
  ...host,
  kind: host.id === "local" ? "local" : "ssh",
  platforms: [],
  hubInstalled: true,
  agentDeviceInstalled: true,
}));

it.effect.each([
  { initialFailure: true, requestFailure: false, detail: "simctl timed out" },
  { initialFailure: false, requestFailure: false, detail: "simctl timed out" },
  { initialFailure: false, requestFailure: true, detail: "list" },
])("device_open: reports listing failure and tells the caller how to retry (%j)", (scenario) =>
  Effect.gen(function* () {
    let listings = 0;
    const ready: DeviceHost.DeviceHostReady = {
      nodePath: nodePath,
      hub: { origin: "http://device.test" },
      devices: {
        list: Effect.suspend((): DeviceHost.DeviceOperations["list"] => {
          const successfulListings = scenario.initialFailure ? 0 : scenario.requestFailure ? 1 : 2;
          if (++listings <= successfulListings) {
            return Effect.succeed({ devices: [{ ...device, booted: false }], detail: undefined });
          }
          return scenario.requestFailure
            ? Effect.fail(new DeviceOperationError({ operation: "list", reason: "request_failed", cause: null }))
            : Effect.succeed({ devices: [], detail: scenario.detail, incompletePlatforms: ["ios"] });
        }),
        boot: () => Effect.succeed("booted-device"),
        attach: () => Effect.die("A failed listing must not attach a device"),
        shutdown: () => Effect.void,
        screenshot: () => Effect.succeed(new Uint8Array()),
      },
      run: () => Effect.die("A failed listing must not run a command"),
      helpers: { serveSimAxSettings: null, serveSimCli: null },
    };
    const host: DeviceHost.DeviceHost["Service"] = {
      id: "local",
      label: "This machine",
      summary: Effect.succeed({
        id: "local",
        label: "This machine",
        kind: "local",
        platforms: [{ platform: "ios", available: true }],
        hubInstalled: true,
        agentDeviceInstalled: true,
      }),
      platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
      ensureReady: () => Effect.succeed(ready),
      ensureAgentReady: () => Effect.succeed({ ...ready, agentDevice: null }),
      current: Effect.succeed(ready),
      stop: Effect.void,
      stopAgent: Effect.void,
    };
    const service = yield* DeviceService.makeWithHosts(new Map([[host.id, host]]));
    const tools = yield* handlers.pipe(Effect.provideService(DeviceService.DeviceService, service));
    const error = yield* tools.device_open({ deviceId: DeviceId.make(device.id) }).pipe(
      Effect.provideService(DeviceCaller, {
        requireDeviceAccess: Effect.succeed(ThreadId.make("thread-listing-failure")),
        workspaceRoot: () => Effect.succeed(undefined),
      }),
      Effect.flip,
    );
    expect(error._tag).toBe("DeviceToolUnavailableError");
    expect(error.message).toContain(scenario.detail);
    expect(error.message).toContain("Call device_list to retry.");
    expect((yield* service.state).sessions).toEqual([]);
  }).pipe(
    Effect.provide(layerSettings({ enableDeviceSupport: true, enableAgentDeviceAccess: true })),
    Effect.provide(deviceRuntime),
    Effect.scoped,
  ),
);

it.effect("device_screenshot and device_close: target a session by the id it was opened as", () =>
  Effect.gen(function* () {
    const model = { ...device, id: "pool-model", booted: false };
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jrMkAAAAASUVORK5CYII=", "base64");
    const threadId = ThreadId.make("thread-model-alias");
    const shots: string[] = [];
    const shutdowns: string[] = [];
    let running = false;
    const ready: DeviceHost.DeviceHostReady = {
      nodePath: nodePath,
      hub: { origin: "http://device.test" },
      devices: {
        list: Effect.sync(() => ({ devices: running ? [model, device] : [model], detail: undefined })),
        boot: () => Effect.sync(() => { running = true; return device.id; }),
        attach: () => Effect.void,
        shutdown: ({ id }) => Effect.sync(() => { running = false; shutdowns.push(id); }),
        screenshot: ({ id }) => Effect.sync(() => { shots.push(id); return png; }),
      },
      run: () => Effect.die("Unexpected host command"),
      helpers: { serveSimAxSettings: null, serveSimCli: null },
    };
    const host: DeviceHost.DeviceHost["Service"] = {
      id: "local",
      label: "This machine",
      summary: Effect.succeed(hosts[0]!),
      platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
      ensureReady: () => Effect.succeed(ready),
      ensureAgentReady: () => Effect.succeed({ ...ready, agentDevice: null }),
      current: Effect.succeed(ready),
      stop: Effect.void,
      stopAgent: Effect.void,
    };
    const service = yield* DeviceService.makeWithHosts(new Map([[host.id, host]]));
    const tools = yield* handlers.pipe(Effect.provideService(DeviceService.DeviceService, service));
    const caller = { requireDeviceAccess: Effect.succeed(threadId), workspaceRoot: () => Effect.succeed(undefined) };
    const opened = yield* service.open({ threadId, deviceId: model.id, platform: model.platform });
    expect(opened).toMatchObject({ deviceId: device.id, openedAs: model.id });
    const shot = yield* tools.device_screenshot({ deviceId: model.id }).pipe(Effect.provideService(DeviceCaller, caller));
    expect(shot).toMatchObject({ device: { id: device.id }, screenshot: { mimeType: "image/png", width: 1, height: 1 } });
    expect(shots).toEqual([device.id]);
    expect(yield* tools.device_close({ deviceId: model.id, shutdown: true }).pipe(Effect.provideService(DeviceCaller, caller))).toEqual({});
    expect(shutdowns).toEqual([device.id]);
    expect(yield* service.sessionsForThread(threadId)).toEqual([]);
    const closed = yield* tools.device_screenshot({ deviceId: model.id }).pipe(Effect.provideService(DeviceCaller, caller), Effect.flip);
    expect(closed._tag).toBe("DeviceToolUnavailableError");
  }).pipe(
    Effect.provide(layerSettings({ enableDeviceSupport: true, enableAgentDeviceAccess: true })),
    Effect.provide(deviceRuntime),
    Effect.scoped,
  ),
);

const pixel = {
  ...device,
  id: "emulator-5554",
  platform: "android" as const,
  name: "Pixel_API_35",
  version: "35",
};
const threadId = ThreadId.make("thread-targets");
const caller = {
  requireDeviceAccess: Effect.succeed(threadId),
  workspaceRoot: () => Effect.succeed(undefined),
};
const deviceLayer = Layer.mergeAll(
  deviceRuntime,
  Layer.succeed(DeviceCaller, caller),
  layerSettings({ enableDeviceSupport: true, enableAgentDeviceAccess: true }),
);

const mockHost = (id: string, devices: ReadonlyArray<DeviceHost.HostDevice>) => {
  const events: string[] = [];
  const record = (event: string) =>
    Effect.sync(() => {
      events.push(event);
    });
  const inventory = {
    devices,
    listings: 0,
    boot: (): string => {
      throw new Error("Unexpected boot");
    },
  };
  const ready: DeviceHost.DeviceHostAgentReady = {
    nodePath: "/node",
    hub: { origin: `http://${id}.test` },
    agentDevice: { baseUrl: `http://${id}.test`, token: "test", entryPath: "/agent-device" },
    devices: {
      list: Effect.sync(() => {
        inventory.listings++;
        return { devices: inventory.devices, detail: undefined };
      }),
      boot: () => Effect.sync(() => inventory.boot()),
      attach: (target) => record(`attach:${target.id}`),
      shutdown: (target) => record(`shutdown:${target.id}`),
      screenshot: (target) =>
        record(`shot:${target.id}`).pipe(
          Effect.as(
            Buffer.from(
              "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jrMkAAAAASUVORK5CYII=",
              "base64",
            ),
          ),
        ),
    },
    run: () => Effect.succeed({ code: 0, stdout: " V....D libx264", stderr: "" }),
    helpers: { serveSimAxSettings: null, serveSimCli: null },
  };
  const label = id === "local" ? "This machine" : "Mac mini";
  const host: DeviceHost.DeviceHost["Service"] = {
    id,
    label,
    summary: Effect.succeed({
      id,
      label,
      kind: id === "local" ? "local" : "ssh",
      platforms: [
        { platform: "ios", available: true },
        { platform: "android", available: true },
      ],
      hubInstalled: true,
      agentDeviceInstalled: true,
    }),
    platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
    ensureReady: () => Effect.succeed(ready),
    ensureAgentReady: () => record("agent").pipe(Effect.as(ready)),
    current: Effect.succeed(ready),
    stop: Effect.void,
    stopAgent: Effect.void,
  };
  return { host, inventory, events };
};

const mockDevices = Effect.fnUntraced(function* (
  ...hosts: ReadonlyArray<DeviceHost.DeviceHost["Service"]>
) {
  const launchers = new Map<string, ReadonlyArray<string>>();
  const service = yield* DeviceService.makeWithHosts(
    new Map(hosts.map((host) => [host.id, host])),
    undefined,
    (id) => Effect.succeed(`/${id}.json`),
    undefined,
    {
      bind: ({ session, targetArgs }) =>
        Effect.sync(() => {
          launchers.set(session, targetArgs);
          return `/targets/${session}/agent-device`;
        }),
      prune: (live) =>
        Effect.sync(() => {
          for (const session of launchers.keys()) if (!live.has(session)) launchers.delete(session);
        }),
    },
  );
  const tools = yield* handlers.pipe(Effect.provideService(DeviceService.DeviceService, service));
  return { tools, service, launchers };
});

it.effect("device_open: writes a Windows launcher as a PowerShell command", () =>
  Effect.gen(function* () {
    const local = mockHost("local", [pixel]);
    const command = "C:\\Users\\O'Neil\\T3 Code\\O’Brien\\agent-device.cmd";
    const service = yield* DeviceService.makeWithHosts(
      new Map([[local.host.id, local.host]]),
      undefined,
      () => Effect.succeed("/local.json"),
      undefined,
      { bind: () => Effect.succeed(command), prune: () => Effect.void },
    );
    const tools = yield* handlers.pipe(Effect.provideService(DeviceService.DeviceService, service));
    const opened = yield* tools.device_open({ platform: "android" }).pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
    );
    expect(opened.agentDevice.command).toBe(command);
    expect(opened.quickStart).toContain(
      "Drive it with & 'C:\\Users\\O''Neil\\T3 Code\\O’’Brien\\agent-device.cmd' (bound to this device",
    );
  }).pipe(Effect.provide(deviceLayer), Effect.scoped),
);

it.effect(
  "device_open: keeps concurrent iOS and Android sessions isolated through AVD reopens and shutdown",
  () =>
    Effect.gen(function* () {
      const local = mockHost("local", [device, pixel]);
      const { tools, launchers } = yield* mockDevices(local.host);
      const android = { deviceId: pixel.name, hostId: "This machine" };
      const [ios, emulator] = yield* Effect.all(
        [tools.device_open({ platform: "ios" }), tools.device_open(android)],
        { concurrency: 2 },
      );
      for (const [opened, target, selector] of [
        [ios, device, "--udid"],
        [emulator, pixel, "--serial"],
      ] as const) {
        const { session, targetArgs, command } = opened.agentDevice;
        expect(command).toBe(`/targets/${session}/agent-device`);
        expect(targetArgs).toEqual([
          "--platform",
          target.platform,
          selector,
          target.id,
          "--config",
          "/local.json",
          "--session",
          session,
        ]);
        expect(launchers.get(session)).toEqual(targetArgs);
      }
      expect(launchers.size).toBe(2);
      expect((yield* tools.device_list({})).open).toHaveLength(2);
      expect((yield* tools.device_open({ deviceId: pixel.id })).agentDevice).toEqual(
        emulator.agentDevice,
      );
      expect((yield* tools.device_screenshot(android)).device.id).toBe(pixel.id);
      yield* tools.device_close({ ...android, shutdown: true });
      expect(local.events.filter((event) => event.startsWith("shutdown:"))).toEqual([
        `shutdown:${pixel.id}`,
      ]);
      expect([...launchers.keys()]).toEqual([ios.agentDevice.session]);
      expect((yield* tools.device_screenshot({})).device).toEqual(device);
      expect((yield* tools.device_list({ hostId: "local" })).open).toEqual([
        { hostId: "local", deviceId: device.id },
      ]);
    }).pipe(Effect.provide(deviceLayer), Effect.scoped),
);

it.effect(
  "device_open: rejects contradictory platform and id before starting the agent or attaching",
  () =>
    Effect.gen(function* () {
      const local = mockHost("local", [device, pixel]);
      const { tools, service, launchers } = yield* mockDevices(local.host);
      for (const input of [
        { deviceId: pixel.name, platform: "ios" },
        { deviceId: device.id, platform: "android" },
      ] as const) {
        const failed = yield* Effect.flip(tools.device_open(input));
        expect(failed.message).toContain(input.deviceId);
        expect(failed.message).toContain(input.platform);
        expect(failed.message).toContain("device_list");
      }
      expect(local.events).toEqual([]);
      expect(launchers.size).toBe(0);
      expect((yield* service.state).sessions).toEqual([]);
      expect(
        (yield* tools.device_open({ deviceId: pixel.name, platform: "android" })).device,
      ).toEqual(pixel);
    }).pipe(Effect.provide(deviceLayer), Effect.scoped),
);

it.effect.each([
  {
    problem: "platform change",
    input: device.id,
    before: device,
    after: { ...pixel, id: device.id },
  },
  {
    problem: "reassigned serial",
    input: pixel.name,
    before: pixel,
    after: { ...pixel, name: "Other_AVD" },
  },
])("device_open: refuses a $problem between selection and attach", ({ input, before, after }) =>
  Effect.gen(function* () {
    const local = mockHost("local", [before]);
    const { tools, service } = yield* mockDevices({
      ...local.host,
      ensureAgentReady: () =>
        local.host
          .ensureAgentReady(() => Effect.void)
          .pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                local.inventory.devices = [after];
              }),
            ),
          ),
    });
    expect(yield* Effect.flip(tools.device_open({ deviceId: input }))).toMatchObject({
      _tag: "DeviceNotFoundError",
      deviceId: input,
    });
    expect(local.events).toEqual(["agent"]);
    expect((yield* service.state).sessions).toEqual([]);
  }).pipe(Effect.provide(deviceLayer), Effect.scoped),
);

it.effect("device_list: keeps an AVD open when discovery temporarily reports only its serial", () =>
  Effect.gen(function* () {
    const local = mockHost("local", [pixel]);
    const { tools, launchers } = yield* mockDevices(local.host);
    yield* tools.device_open({ deviceId: pixel.name });
    local.inventory.devices = [{ ...pixel, name: pixel.id }];
    expect((yield* tools.device_list({})).open).toHaveLength(1);
    expect(launchers.size).toBe(1);
    local.inventory.devices = [pixel];
    expect((yield* tools.device_list({})).open).toHaveLength(1);
    expect((yield* tools.device_screenshot({ deviceId: pixel.name })).device).toEqual(pixel);
  }).pipe(Effect.provide(deviceLayer), Effect.scoped),
);

it.effect("device_open: drops an old AVD alias when its serial is opened for another emulator", () =>
  Effect.gen(function* () {
    const local = mockHost("local", [pixel]);
    const { tools, launchers } = yield* mockDevices(local.host);
    yield* tools.device_open({ deviceId: pixel.name });
    local.inventory.devices = [{ ...pixel, name: "Other_AVD" }];
    expect((yield* tools.device_list({})).open).toEqual([]);
    expect(launchers.size).toBe(0);
    const error = yield* Effect.flip(tools.device_close({ deviceId: pixel.name, shutdown: true }));
    expect(error.message).toContain("no shutdown was attempted");
    expect(local.events).not.toContain(`shutdown:${pixel.id}`);
    yield* tools.device_open({ deviceId: pixel.id });
    expect((yield* Effect.flip(tools.device_screenshot({ deviceId: pixel.name })))._tag).toBe(
      "DeviceToolUnavailableError",
    );
    expect(local.events).not.toContain(`shot:${pixel.id}`);
  }).pipe(Effect.provide(deviceLayer), Effect.scoped),
);

it.effect("device_open: accepts the host's unchanged boot id before discovery catches up", () =>
  Effect.gen(function* () {
    const local = mockHost("local", [{ ...pixel, booted: false }]);
    local.inventory.boot = () => pixel.id;
    const { tools } = yield* mockDevices(local.host);
    expect((yield* tools.device_open({ deviceId: pixel.id })).device.id).toBe(pixel.id);
  }).pipe(Effect.provide(deviceLayer), Effect.scoped),
);

it.effect.each(["missing", "stopped", "other platform", "other AVD", "physical device"])(
  "device_open: rejects invalid boot result (%s) and retries after discovery recovers",
  (state) =>
    Effect.gen(function* () {
      const model = { ...pixel, id: pixel.name, booted: false };
      const local = mockHost("local", [model]);
      local.inventory.boot = () => {
        local.inventory.devices =
          state === "missing"
            ? [model]
            : state === "stopped"
              ? [{ ...pixel, booted: false }]
              : state === "other platform"
                ? [{ ...device, id: pixel.id }]
                : state === "other AVD"
                  ? [{ ...pixel, name: "Other_AVD" }]
                  : [{ ...pixel, physical: true }];
        return pixel.id;
      };
      const { tools, service, launchers } = yield* mockDevices(local.host);
      const open = tools.device_open({ deviceId: model.id });
      expect(yield* Effect.flip(open)).toMatchObject({
        _tag: "DeviceNotFoundError",
        deviceId: pixel.id,
      });
      expect(yield* service.state).toMatchObject({ sessions: [], bootingDevices: [] });
      expect(launchers.size).toBe(0);
      local.inventory.devices = [pixel];
      expect((yield* open).device).toEqual(pixel);
    }).pipe(Effect.provide(deviceLayer), Effect.scoped),
);

it.effect(
  "device_screenshot and device_close: prefer the requested host's alias over another host's exact id",
  () =>
    Effect.gen(function* () {
      const local = mockHost("local", [pixel]);
      const remote = mockHost("mini", [{ ...device, id: pixel.name }]);
      const { service, tools } = yield* mockDevices(local.host, remote.host);
      const alias = { hostId: "local", deviceId: pixel.name };
      yield* service.open({ ...alias, threadId, platform: "android" });
      yield* tools.device_open({ hostId: "mini", deviceId: pixel.name });
      expect((yield* tools.device_screenshot({ deviceId: pixel.name })).device.hostId).toBe("mini");
      expect((yield* tools.device_screenshot(alias)).device.id).toBe(pixel.id);
      yield* tools.device_close({ ...alias, shutdown: true });
      expect(local.events).toContain(`shutdown:${pixel.id}`);
      expect(remote.events).not.toContain(`shutdown:${pixel.name}`);
      expect((yield* tools.device_screenshot({ hostId: "mini" })).device.id).toBe(pixel.name);
    }).pipe(Effect.provide(deviceLayer), Effect.scoped),
);

it.effect("device_open: skips discovery for known host labels and iOS IDs but checks unscoped Android IDs", () =>
  Effect.gen(function* () {
    const local = mockHost("local", [device, pixel]);
    const remote = mockHost("mini", []);
    const { tools, service } = yield* mockDevices(local.host, remote.host);
    yield* service.list;
    remote.inventory.devices = [pixel];
    remote.inventory.listings = 0;
    const scoped = yield* tools.device_open({ deviceId: pixel.id, hostId: "THIS MACHINE" });
    expect(scoped.device).toEqual(pixel);
    expect(remote.inventory.listings).toBe(0);
    expect((yield* tools.device_open({ deviceId: device.id })).device).toEqual(device);
    expect(remote.inventory.listings).toBe(0);
    const ambiguous = yield* Effect.flip(tools.device_open({ deviceId: pixel.id }));
    expect(ambiguous.message).toContain("is on more than one host");
    expect(remote.inventory.listings).toBe(1);
  }).pipe(Effect.provide(deviceLayer), Effect.scoped),
);

it.effect("device_open: resolves neither a missing nor an ambiguous AVD and retries by serial", () =>
  Effect.gen(function* () {
    const local = mockHost("local", [pixel, { ...pixel, id: "emulator-5556" }]);
    const { tools } = yield* mockDevices(local.host);
    for (const target of [{ deviceId: "missing" }, { deviceId: pixel.name, hostId: "local" }]) {
      const failure = yield* Effect.flip(tools.device_open(target));
      expect(failure.message).toContain(`No device ${target.deviceId}`);
      expect(failure.message).toContain("device_list");
    }
    expect(local.events).toEqual([]);
    expect((yield* tools.device_open({ deviceId: pixel.id })).device).toEqual(pixel);
  }).pipe(Effect.provide(deviceLayer), Effect.scoped),
);

describe("device tool helpers", () => {
  it.effect("resolves a host by exact id or case-insensitive label", () =>
    Effect.gen(function* () {
      const mac = "0dc4f37b-5e0a-4f4c-9a51-0c6b8e8a1f2d";
      expect(yield* resolveHostId(hosts, undefined)).toBeUndefined();
      expect(yield* resolveHostId([...hosts, { ...hosts[1]!, label: "local" }], "local")).toBe(
        "local",
      );
      expect(yield* resolveHostId(hosts, mac)).toBe(mac);
      expect(yield* resolveHostId(hosts, "olivermac")).toBe(mac);
    }),
  );

  it.effect("rejects an unknown or ambiguous host and lists the candidates", () =>
    Effect.gen(function* () {
      const unknown = yield* Effect.flip(resolveHostId(hosts, "studio"));
      expect(unknown.reason).toContain("This machine (local)");
      expect(unknown.reason).toContain("oliverMac (0dc4f37b-5e0a-4f4c-9a51-0c6b8e8a1f2d)");
      const ambiguous = yield* Effect.flip(resolveHostId(hosts, "mac mini"));
      expect(ambiguous.reason).toContain("Mac mini (mini-1), Mac mini (mini-2)");
      expect(ambiguous.reason).not.toContain("oliverMac");

      const labelPrefix = "a".repeat(63);
      const selectorPrefix = "b".repeat(127);
      const emojiHost = { ...hosts[2]!, label: `${labelPrefix}😀` };
      const unknownEmoji = yield* Effect.flip(resolveHostId([emojiHost], `${selectorPrefix}😀`));
      expect(unknownEmoji.reason.isWellFormed()).toBe(true);
      expect(unknownEmoji.reason).toContain(`No device host ${selectorPrefix}.`);
      expect(unknownEmoji.reason).toContain(`${labelPrefix} (mini-1)`);
    }),
  );

  it("agentDeviceQuickStart: pins unbound Android commands and shows the correct notes", () => {
    const command = "'/tmp/t3 tools/agent-device'";
    const android = { ...device, platform: "android" as const, name: "Pixel", version: "Android 17" };
    const text = agentDeviceQuickStart(android, undefined, "/tmp/t3 tools/agent-device");
    const target = "--platform android --serial ABCD-1234";
    expect(text.split("\n").slice(0, 2)).toEqual([
      "Pixel (Android 17) open in Device panel.",
      `Drive it with ${command} (exact path; always pass ${target}).`,
    ]);
    expect(text).toContain(`Example: ${command} snapshot -i ${target}`);
    expect(text).toContain("record start --scope device /tmp/run.mp4");
    expect(text).not.toContain("--pixel-density");
    expect(text).toContain("screenshot /tmp/shot.png | record start");
    expect(text.split(command)).toHaveLength(3);
    expect(text).not.toContain("removed on close");
    expect(text.endsWith("Android snapshot helper installs on first use.")).toBe(true);
    expect(agentDeviceQuickStart(device)).toContain(
      "agent-device snapshot -i --platform ios --udid ABCD-1234",
    );
    const custom = agentDeviceQuickStart(device, ["--session", "thread-1", "--config", "/tmp/host.json"], "/tmp/t3 tools/agent-device");
    expect(custom).toContain(`${command} snapshot -i --session thread-1 --config /tmp/host.json`);
  });

  it.each([device, pixel])("agentDeviceQuickStart: bounds $platform context independently of path length", (target) => {
    const command = "/state/device/targets/" + "a".repeat(512) + "/agent-device";
    const text = agentDeviceQuickStart(target, [], command);
    expect(text).toContain("open <id> --foreground");
    expect(text).toContain('wait text "Expected"');
    expect(text.split(command)).toHaveLength(2);
    expect(text.length - command.length).toBeLessThanOrEqual(720);
  });

  it("agentDeviceQuickStart: shows bound iOS examples, prerequisites and lifecycle", () => {
    const command = "/state/device/targets/t3-a/agent-device";
    const text = agentDeviceQuickStart(device, [], command);
    expect(text.split(command)).toHaveLength(2);
    const lines = text.split("\n");
    expect(lines).toHaveLength(5);
    expect(lines[1]).toBe(
      `Drive it with ${command} (bound to this device and session, no target flags). Reopen if missing after close/restart.`,
    );
    expect(lines[2]).toBe(
      `Start: open <id> --foreground (apps lists IDs). Use returned refs or snapshot -i. Just looking? device_screenshot.`,
    );
    expect(text).not.toContain("open <id> (or apps)");
    expect(lines[3]).toContain("open <id> [--relaunch] [--metro-port <port>]");
    expect(lines[3]).toContain("open <id> <url>");
    expect(lines[3]).toContain('press "@e3" --settle');
    expect(lines[3]).toContain('fill "@e5" "text" --settle');
    expect(lines[3]).toContain("alert accept");
    expect(lines[3]).toContain("settings appearance dark");
    expect(lines[3]).toContain("install <app> <path>");
    expect(lines[3]).toContain("screenshot /tmp/shot.png");
    expect(lines[3]).toContain("--pixel-density <n>");
    expect(lines[3]).toContain("record start --scope device /tmp/run.mp4 (record stop)");
    expect(lines[3]).toContain("help <cmd> | help workflow");
    expect(lines[3]).toContain('wait text "Expected"');
    expect(lines[4]).toContain("First iOS run builds an XCTest runner");
    expect(lines[3]).not.toMatch(/--(?:platform|udid|serial|config|session)\b/);
    expect(text.match(/device_screenshot/g)).toHaveLength(1);
    expect(text).not.toMatch(/\b(?:simctl|idb|adb|ssh)\b/);
  });

  it.each([
    [{ kind: "eas" } as const, false, "bills per minute", "install-from-source <url>"],
    [{ kind: "simlock" } as const, false, "wiped on end", "starts empty"],
    [{ kind: "simlock", installDirectory: "/lease" } as const, true, "not wiped on end", "from /lease."],
  ])("agentDeviceQuickStart: keeps lease notes for %j", (host, physical, lifecycle, install) => {
    const notes = agentDeviceQuickStart({ ...device, physical }, [], "/bin/agent's-device", host)
      .split("\n");
    expect(notes[1]).toContain(`'/bin/agent'"'"'s-device'`);
    expect(notes.at(-1)).toContain(lifecycle);
    expect(notes.at(-1)).toContain(install);
    expect(notes.at(-1)).toContain("device_close(shutdown: true)");
  });

  it("reads PNG dimensions from the IHDR chunk", () => {
    const png = new Uint8Array(24);
    new DataView(png.buffer).setUint32(0, 0x89504e47);
    new DataView(png.buffer).setUint32(4, 0x0d0a1a0a);
    new DataView(png.buffer).setUint32(12, 0x49484452);
    new DataView(png.buffer).setUint32(16, 1179);
    new DataView(png.buffer).setUint32(20, 2556);
    expect(pngDimensions(png)).toEqual({ width: 1179, height: 2556 });
    expect(pngDimensions(new Uint8Array([1, 2, 3]))).toEqual({ width: 0, height: 0 });
  });
});
