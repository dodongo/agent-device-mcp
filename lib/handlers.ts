import {
  type DeviceError,
  type DeviceHostId,
  type DeviceHostSummary,
  type DeviceId,
  type DevicePlatform,
  type DeviceServiceState,
  type DeviceSummary,
  DeviceToolUnavailableError,
  LOCAL_DEVICE_HOST_ID,
} from "./schemas.ts";
import * as HostProcess from "./internal/HostProcess.ts";
import { splitsSurrogatePair } from "./internal/assistantCitations.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as DeviceService from "./DeviceService.ts";
import { DeviceCaller } from "./DeviceCaller.ts";
import type {
  DeviceToolOpenInput,
  DeviceToolCloseInput,
  DeviceToolTargetInput,
} from "./schemas.ts";

function agentDeviceTargetArgs(device: DeviceSummary): ReadonlyArray<string> {
  return device.platform === "ios"
    ? ["--platform", "ios", "--udid", device.id]
    : ["--platform", "android", "--serial", device.id];
}

const plainWord = /^[a-zA-Z0-9_./:-]+$/;
const shellWord = (value: string) =>
  plainWord.test(value) ? value : "'" + value.replaceAll("'", "'\"'\"'") + "'";

const PLATFORM_QUICK_START = {
  ios: {
    note: "First iOS run builds an XCTest runner (~2m); later runs are fast.",
    screenshot: " (iOS saves 1x; add --pixel-density <n>, usually 3)",
  },
  android: { note: "Android snapshot helper installs on first use.", screenshot: "" },
};

/** `targetArgs` are the flags the command still needs; a bound launcher needs none. */
export function agentDeviceQuickStart(
  device: DeviceSummary,
  targetArgs = agentDeviceTargetArgs(device),
  command = "agent-device",
  host?:
    | { readonly kind: "eas" }
    | { readonly kind: "simlock"; readonly installDirectory?: string },
  hostPlatform?: NodeJS.Platform,
): string {
  const executable =
    hostPlatform === "win32" && !plainWord.test(command)
      ? "& '" + command.replace(/['\u2018-\u201b]/g, "$&$&") + "'"
      : shellWord(command);
  const target = targetArgs.map(shellWord).join(" ");
  const platform = PLATFORM_QUICK_START[device.platform];
  let platformNotes = platform.note;
  switch (host?.kind) {
    case "simlock":
      platformNotes = [
        device.physical
          ? "Real Simlock lease (not wiped on end; removes added non-store apps, keeps data/keychain). Call device_close(shutdown: true) when done."
          : "Simlock lease (starts empty, wiped on end). Call device_close(shutdown: true) when done.",
        host.installDirectory ? `Run install from ${host.installDirectory}.` : "",
      ]
        .filter(Boolean)
        .join(" ");
      break;
    case "eas":
      platformNotes =
        "Cloud Expo Simulators session (bills per minute, starts empty): call device_close(shutdown: true) when done. Use install-from-source <url> (iOS .tar.gz with .app) or install <app> <path>.";
      break;
  }
  return [
    `${device.name} (${device.version}) open in Device panel.`,
    target === ""
      ? `Drive it with ${executable} (bound to this device and session, no target flags). Reopen if missing after close/restart.`
      : `Drive it with ${executable} (exact path; always pass ${target}).`,
    target === ""
      ? "Start: open <id> --foreground (apps lists IDs). Use returned refs or snapshot -i. Just looking? device_screenshot."
      : `Run open <id> (list IDs with apps) before snapshot/screenshot/input; use device_screenshot just to look. Example: ${executable} snapshot -i ${target}`,
    `Subcommands: open <id> [--relaunch] [--metro-port <port>] | open <id> <url> | press "@e3" --settle | fill "@e5" "text" --settle | wait text "Expected" | alert accept | settings appearance dark | install <app> <path> | screenshot /tmp/shot.png${platform.screenshot} | record start --scope device /tmp/run.mp4 (record stop) | help <cmd> | help workflow.`,
    platformNotes,
  ].filter(Boolean).join("\n");
}

const slicePrefix = (text: string, max: number) =>
  text.slice(0, splitsSurrogatePair(text, max) ? max - 1 : max);

export const resolveHostId = Effect.fn("handlers.resolveHostId")(function* (
  hosts: ReadonlyArray<DeviceHostSummary>,
  hostId: string | undefined,
): Effect.fn.Return<DeviceHostId | undefined, DeviceToolUnavailableError> {
  if (!hostId) return undefined;
  const exact = hosts.find((host) => host.id === hostId);
  if (exact) return exact.id;
  const labelMatches = hosts.filter((host) => host.label.toLowerCase() === hostId.toLowerCase());
  if (labelMatches.length === 1) return labelMatches[0]!.id;
  const candidates = labelMatches.length > 1 ? labelMatches : hosts;
  const listed = [
    ...candidates.slice(0, 10).map((host) => `${slicePrefix(host.label, 64)} (${host.id})`),
    ...(candidates.length > 10 ? [`${candidates.length - 10} more`] : []),
  ].join(", ");
  const selector = slicePrefix(hostId, 128);
  return yield* new DeviceToolUnavailableError({
    reason:
      labelMatches.length > 1
        ? `Several device hosts are named ${selector}; pass one id: ${listed}.`
        : `No device host ${selector}. Known hosts: ${listed || "none"}.`,
  });
});

const hostName = (host: { readonly id: DeviceHostId; readonly label?: string | undefined }) =>
  host.label === undefined ? `hostId ${host.id}` : `'${host.label}' (hostId ${host.id})`;

const mapLocateErrors = <A, R>(
  effect: Effect.Effect<
    A,
    | DeviceService.DeviceHostAmbiguousError
    | DeviceService.DeviceOnOtherHostError
    | DeviceService.DeviceListFailedError,
    R
  >,
) =>
  effect.pipe(
    Effect.catchTags({
      DeviceHostAmbiguousError: (error) =>
        Effect.fail(
          new DeviceToolUnavailableError({
            reason: `Device ${error.deviceId} is on more than one host: ${error.hosts.map(hostName).join(", ")}. Pass hostId.`,
          }),
        ),
      DeviceListFailedError: (error) =>
        Effect.fail(
          new DeviceToolUnavailableError({
            reason: `${error.message} Call device_list to retry.`,
          }),
        ),
      DeviceOnOtherHostError: (error) =>
        Effect.fail(
          new DeviceToolUnavailableError({
            reason: `Device ${error.deviceId} is not on ${hostName(error.host)}. It is on ${error.hosts.map(hostName).join(", ")}; pass that hostId.`,
          }),
        ),
    }),
  );

const failedHosts = <H extends { readonly id: DeviceHostId }>(
  state: { readonly hostStatuses: DeviceServiceState["hostStatuses"] },
  hosts: ReadonlyArray<H>,
) =>
  hosts.flatMap((host) => {
    const status = state.hostStatuses[host.id];
    return status?.status === "failed" && status.detail ? [{ host, detail: status.detail }] : [];
  });

const pickDevice = Effect.fn("handlers.pickDevice")(function* (
  state: {
    readonly hosts: ReadonlyArray<DeviceHostSummary>;
    readonly hostStatuses: DeviceServiceState["hostStatuses"];
    readonly devices: ReadonlyArray<DeviceSummary>;
  },
  input: {
    readonly deviceId?: DeviceId | undefined;
    readonly platform?: DevicePlatform | undefined;
    readonly hostId?: DeviceHostId | undefined;
  },
): Effect.fn.Return<DeviceSummary, DeviceToolUnavailableError, DeviceService.DeviceService> {
  if (input.deviceId !== undefined) {
    const { deviceId, hostId } = input;
    const devices = yield* DeviceService.DeviceService;
    const located = yield* devices.locateDevice({ deviceId, hostId }).pipe(mapLocateErrors);
    if (Option.isSome(located)) {
      const device = located.value;
      if (input.platform !== undefined && device.platform !== input.platform) {
        return yield* new DeviceToolUnavailableError({
          reason: `Device ${deviceId} on host ${device.hostId} is ${device.platform}, not ${input.platform}. Call device_list for current ids.`,
        });
      }
      return device;
    }
    const target =
      hostId === undefined
        ? undefined
        : (state.hosts.find((host) => host.id === hostId) ?? { id: hostId });
    const failures = failedHosts(state, target === undefined ? state.hosts : [target]).map(
      ({ host, detail }) => `${hostName(host)} failed to start: ${detail}`,
    );
    return yield* new DeviceToolUnavailableError({
      reason: [
        `No device ${deviceId} on ${target === undefined ? "any host" : hostName(target)}.`,
        ...failures,
        "Call device_list for current ids.",
      ].join(" "),
    });
  }
  const hostId = input.hostId ?? LOCAL_DEVICE_HOST_ID;
  const candidates = state.devices.filter(
    (device) =>
      device.hostId === hostId &&
      (input.platform === undefined || device.platform === input.platform),
  );
  if (candidates.length === 0) {
    const [failure] = failedHosts(state, [{ id: hostId }]);
    return yield* new DeviceToolUnavailableError({
      reason:
        failure !== undefined
          ? failure.detail
          : input.platform === undefined
            ? "No simulators or emulators were found. Call device_list to see why."
            : `No ${input.platform} devices were found on host ${hostId}. Call device_list to see why.`,
    });
  }
  const platforms = new Set(candidates.map((device) => device.platform));
  if (input.platform === undefined && platforms.size > 1) {
    return yield* new DeviceToolUnavailableError({
      reason: "Both iOS and Android devices are available; pass platform or deviceId.",
    });
  }
  return candidates.find((device) => device.booted) ?? candidates[0]!;
});

const toolError = (error: DeviceError | DeviceToolUnavailableError) => error;

const handle = {
  device_list: Effect.fnUntraced(function* (input: { readonly hostId?: string | undefined }) {
    const caller = yield* DeviceCaller;
    const callerThreadId = yield* caller.requireDeviceAccess;
    const devices = yield* DeviceService.DeviceService;
    const state = yield* devices.list;
    if (state.hostStatus === "disabled") {
      return yield* new DeviceToolUnavailableError({
        reason:
          "Device support is off. Ask the user to enable it in the Device panel before installing or starting device tools.",
      });
    }
    const hostId = yield* resolveHostId(state.hosts, input?.hostId);
    const open = state.sessions
      .filter(
        (session) =>
          session.threadId === callerThreadId &&
          (hostId === undefined || session.hostId === hostId),
      )
      .map((session) => ({ hostId: session.hostId, deviceId: session.deviceId }));
    return {
      hostStatuses: Object.fromEntries(
        Object.entries(state.hostStatuses).filter(([id]) => !hostId || id === hostId),
      ),
      hosts: hostId ? state.hosts.filter((host) => host.id === hostId) : state.hosts,
      devices: hostId ? state.devices.filter((device) => device.hostId === hostId) : state.devices,
      open,
    };
  }, Effect.mapError(toolError)),
  device_open: Effect.fnUntraced(function* (input: DeviceToolOpenInput) {
    const caller = yield* DeviceCaller;
    const callerThreadId = yield* caller.requireDeviceAccess;
    const devices = yield* DeviceService.DeviceService;
    const known = yield* devices.state;
    const knownHostId = yield* resolveHostId(known.hosts, input.hostId).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    // open checks the device itself; list only to find it, as listing waits on every host.
    // Simulator ids are unique across hosts, but another host can have an AVD of the same name.
    const listed = known.devices.some(
      (device) =>
        device.id === input.deviceId &&
        (input.hostId === undefined ? device.platform === "ios" : device.hostId === knownHostId),
    );
    const state = listed ? known : yield* devices.list;
    if (state.hostStatus === "disabled") {
      return yield* new DeviceToolUnavailableError({
        reason:
          "Device support is off. Ask the user to enable it in the Device panel before installing or starting device tools.",
      });
    }
    const hostId = yield* resolveHostId(state.hosts, input.hostId);
    const target = yield* pickDevice(state, { ...input, hostId });
    // Resolve consent and agent connectivity before booting or registering a session.
    if (!(yield* devices.agentReadinessIfSupported(target.hostId))) {
      return yield* new DeviceToolUnavailableError({
        reason:
          "Agent device access requires enabled device support, agent access, and an available simulator platform on this host.",
      });
    }
    const session = yield* devices
      .open(
        {
          threadId: callerThreadId,
          hostId: target.hostId,
          deviceId: input.deviceId ?? target.id,
          platform: target.platform,
        },
        { workspaceRoot: yield* caller.workspaceRoot(callerThreadId) },
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === "DeviceOperationError" && error.operation === "list"
            ? new DeviceToolUnavailableError({
                reason: `${DeviceService.isDeviceListFailedError(error.cause) ? error.cause.message : error.message} Call device_list to retry.`,
              })
            : error,
        ),
      );
    const after = yield* devices.state;
    const device =
      after.devices.find(
        (candidate) => candidate.hostId === session.hostId && candidate.id === session.deviceId,
      ) ?? target;
    // Target the opened device: an Expo device and its agent-device daemon
    // exist only once its session runs, and Android ids change on boot.
    const opened = {
      threadId: callerThreadId,
      hostId: session.hostId,
      deviceId: session.deviceId,
    };
    const holders: string[] = [];
    for (const claim of yield* devices.agentClaims(opened)) {
      if (!caller.claimHolder) {
        holders.push(claim.threadId);
        continue;
      }
      const { claimHolder, withClaimHolderLock } = caller;
      let holder: string | undefined;
      const idle = Effect.suspend(() => claimHolder(claim.threadId)).pipe(
        Effect.option,
        Effect.map((status) => {
          const thread = Option.getOrUndefined(status);
          holder = thread ? `'${slicePrefix(thread.title, 64)}' (${claim.threadId})` : claim.threadId;
          return thread === null;
        }),
      );
      const released = yield* devices
        .releaseIdleClaim(claim, idle, (release) => withClaimHolderLock(claim.threadId, release))
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not release an idle thread's device claim", { cause }).pipe(
              Effect.as(false),
            ),
          ),
        );
      if (!released && holder !== undefined) holders.push(holder);
    }
    const agent = yield* devices.agentTarget(opened);
    const hostKind = after.hosts.find((host) => host.id === device.hostId)?.kind;
    const targetArgs = [
      ...(agent.agentDeviceId === null
        ? []
        : agentDeviceTargetArgs({ ...device, id: agent.agentDeviceId })),
      ...agent.args,
    ];
    const launcher = yield* devices.agentLauncher({ ...opened, targetArgs });
    if (Option.isNone(launcher)) {
      return yield* new DeviceToolUnavailableError({
        reason:
          "The device was closed while device_open was preparing it. Call device_open again only if you still need it.",
      });
    }
    const command = launcher.value;
    return {
      device,
      agentDevice: { command, targetArgs, session: agent.session },
      quickStart: [
        ...(holders.length > 0
          ? [
              holders.length === 1
                ? `Thread ${holders[0]} also has this device open and may be driving it. If a command fails with DEVICE_IN_USE, open another device from device_list or wait for that thread.`
                : `Threads ${holders.join(", ")} also have this device open and may be driving it. If a command fails with DEVICE_IN_USE, open another device from device_list or wait for those threads.`,
            ]
          : []),
        agentDeviceQuickStart(
          device,
          [],
          command,
          hostKind === "simlock"
            ? {
                kind: "simlock",
                ...(agent.installDirectory ? { installDirectory: agent.installDirectory } : {}),
              }
            : hostKind === "eas"
              ? { kind: "eas" }
              : undefined,
          yield* HostProcess.Platform,
        ),
      ].join("\n"),
    };
  }, Effect.mapError(toolError)),
  device_screenshot: Effect.fnUntraced(function* (input: DeviceToolTargetInput) {
    const caller = yield* DeviceCaller;
    const callerThreadId = yield* caller.requireDeviceAccess;
    const devices = yield* DeviceService.DeviceService;
    const threadId = callerThreadId;
    const hostId =
      input.hostId === undefined
        ? undefined
        : yield* resolveHostId((yield* devices.state).hosts, input.hostId);
    const target =
      input.deviceId === undefined
        ? (yield* devices.sessionsForThread(threadId)).findLast(
            (session) => hostId === undefined || session.hostId === hostId,
          )
        : Option.getOrUndefined(
            yield* devices
              .locateSession({ threadId, deviceId: input.deviceId, hostId })
              .pipe(mapLocateErrors),
          );
    if (!target) {
      return yield* new DeviceToolUnavailableError({
        reason:
          input.deviceId === undefined
            ? "No device is open in this thread. Call device_open first."
            : `Device ${input.deviceId} is not open in this thread. Call device_open first.`,
      });
    }
    const shot = yield* devices.screenshot(target);
    return {
      device: shot.device,
      screenshot: {
        mimeType: "image/png" as const,
        data: Buffer.from(shot.png).toString("base64"),
        ...pngDimensions(shot.png),
      },
    };
  }, Effect.mapError(toolError)),
  device_close: Effect.fnUntraced(function* (input: DeviceToolCloseInput) {
    const caller = yield* DeviceCaller;
    const callerThreadId = yield* caller.requireDeviceAccess;
    const devices = yield* DeviceService.DeviceService;
    const deviceId = input.deviceId;
    const inputHostId =
      input.hostId === undefined
        ? undefined
        : yield* resolveHostId((yield* devices.state).hosts, input.hostId);
    const open =
      deviceId === undefined
        ? Option.none()
        : yield* devices
            .locateSession({ threadId: callerThreadId, deviceId, hostId: inputHostId })
            .pipe(mapLocateErrors);
    const hostId = Option.isSome(open) ? open.value.hostId : inputHostId;
    yield* devices.close({
      threadId: callerThreadId,
      ...(hostId === undefined ? {} : { hostId }),
      ...(deviceId === undefined ? {} : { deviceId }),
      ...(input.shutdown === undefined ? {} : { shutdown: input.shutdown }),
    });
    return {};
  }, Effect.mapError(toolError)),
};

export const handlers = Effect.map(DeviceService.DeviceService, (devices) => {
  const bind =
    <I, A, E, R>(run: (input: I) => Effect.Effect<A, E, R>) =>
    (input: I) =>
      Effect.provideService(run(input), DeviceService.DeviceService, devices);
  return {
    device_list: bind(handle.device_list),
    device_open: bind(handle.device_open),
    device_screenshot: bind(handle.device_screenshot),
    device_close: bind(handle.device_close),
  };
});

export function pngDimensions(png: Uint8Array): { width: number; height: number } {
  if (png.length < 24) return { width: 0, height: 0 };
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const isPng =
    view.getUint32(0) === 0x89504e47 &&
    view.getUint32(4) === 0x0d0a1a0a &&
    view.getUint32(12) === 0x49484452;
  return isPng
    ? { width: view.getUint32(16), height: view.getUint32(20) }
    : { width: 0, height: 0 };
}
