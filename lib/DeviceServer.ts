import * as NodeSqlite from "node:sqlite";

import { McpSchema } from "effect/ai";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { ThreadId } from "./baseSchemas.ts";
import {
  PENDING_LEASE,
  deviceLeaseTransitions,
  type DeviceLease,
  type LeaseEnd,
} from "./device-lease-machine.ts";
import { ensureDeviceDirectory } from "./DeviceDirectory.ts";
import type { DeviceCaller } from "./DeviceCaller.ts";
import { type DeviceEndpoint, deviceEndpointPath, readDeviceEndpoint } from "./deviceEndpoint.ts";
import {
  DEFAULT_DEVICE_SETTINGS,
  DeviceEnvironment,
  DeviceConfiguration,
} from "./DeviceEnvironment.ts";
import { DeviceSecrets } from "./DeviceSecrets.ts";
import * as DeviceServiceModule from "./DeviceService.ts";
import { DeviceService } from "./DeviceService.ts";
import { listenForDeviceMcp, type DeviceRoutes } from "./internal/deviceMcpTransport.ts";

export { DeviceListener } from "./internal/deviceMcpTransport.ts";
import { ProcessId } from "./internal/HostProcess.ts";
import * as DeviceNet from "./internal/Net.ts";
import * as ProcessRunner from "./internal/processRunner.ts";
import { DeviceToolUnavailableError } from "./schemas.ts";

export interface DeviceServerOptions {
  readonly baseDir: string;
  readonly stateDir: string;
  readonly environmentIdPath: string;
  readonly version: string;
  readonly accessOffReason: string;
  readonly routes?: DeviceRoutes;
}

class ServerAlreadyRunningError extends Schema.TaggedError<ServerAlreadyRunningError>()(
  "ServerAlreadyRunningError",
  {},
) {}
class ServerOwnershipError extends Schema.TaggedError<ServerOwnershipError>()(
  "ServerOwnershipError",
  { cause: Schema.Defect() },
) {}

const holdServerOwnershipLock = (lockPath: string) =>
  Effect.acquireRelease(
    Effect.try({
      try: () => {
        const db = new NodeSqlite.DatabaseSync(lockPath);
        try {
          db.exec("PRAGMA busy_timeout = 250; BEGIN EXCLUSIVE;");
          return db;
        } catch (cause) {
          db.close();
          throw cause;
        }
      },
      catch: (cause) =>
        cause instanceof Error &&
        (("errcode" in cause && cause.errcode === 5) ||
          ("code" in cause && cause.code === "SQLITE_BUSY"))
          ? new ServerAlreadyRunningError()
          : new ServerOwnershipError({ cause }),
    }),
    (db) => Effect.sync(() => db.close()),
  ).pipe(Effect.asVoid);

export const deviceAccessWithoutProject = (
  settings: Pick<
    DeviceConfiguration,
    "enableDeviceSupport" | "enableAgentDeviceAccess" | "projectSettingsOverrides"
  >,
): boolean =>
  settings.enableDeviceSupport &&
  settings.enableAgentDeviceAccess &&
  !Object.values(settings.projectSettingsOverrides).some(
    (entry) => entry.enableAgentDeviceAccess !== undefined,
  );

export class DeviceConfigurationSource extends Context.Service<
  DeviceConfigurationSource,
  {
    readonly read: Effect.Effect<DeviceConfiguration | undefined, Error>;
    readonly watch: Effect.Effect<Stream.Stream<void>, never, Scope.Scope>;
  }
>()("@dotfiles/device/DeviceConfigurationSource") {}

export class StandaloneConfiguration extends Context.Service<
  StandaloneConfiguration,
  {
    readonly current: Effect.Effect<DeviceConfiguration | undefined>;
    readonly replace: (config: DeviceConfiguration) => Effect.Effect<void>;
    readonly lock: Semaphore.Semaphore;
    readonly sourceChanges: Stream.Stream<void>;
    readonly readSourceChange: (
      force?: boolean,
    ) => Effect.Effect<DeviceConfiguration | undefined, Error>;
  }
>()("@dotfiles/device/StandaloneConfiguration") {}

const sameConfig = Schema.toEquivalence(DeviceConfiguration);

export const standaloneConfigurationLayer = (config: DeviceServerOptions) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(config.stateDir, { recursive: true });
      const source = Option.getOrUndefined(yield* Effect.serviceOption(DeviceConfigurationSource));
      const sourceChanges = source === undefined ? Stream.empty : yield* source.watch;
      let current = source === undefined ? undefined : yield* source.read;
      let lastSource = current;
      const defaults = {
        ...DEFAULT_DEVICE_SETTINGS,
        secretProviders: {},
        projectSettingsOverrides: {},
      };
      const changes = yield* PubSub.unbounded<DeviceConfiguration>();
      const lock = yield* Semaphore.make(1);
      const replace = Effect.fn("StandaloneConfiguration.replace")(function* (
        settings: DeviceConfiguration,
      ) {
        if (current !== undefined && sameConfig(current, settings)) return;
        current = settings;
        yield* PubSub.publish(changes, settings);
      }, Effect.uninterruptible);
      return Context.make(StandaloneConfiguration, {
        current: Effect.sync(() => current),
        replace,
        lock,
        sourceChanges,
        readSourceChange: (force = false) =>
          source?.read.pipe(
            Effect.map((settings) => {
              if (settings === undefined) return undefined;
              if (!force && lastSource !== undefined && sameConfig(lastSource, settings))
                return undefined;
              lastSource = settings;
              return settings;
            }),
          ) ?? Effect.undefined,
      }).pipe(
        Context.add(DeviceEnvironment, {
          baseDir: config.baseDir,
          stateDir: config.stateDir,
          environmentIdPath: config.environmentIdPath,
          getSettings: Effect.sync(() => current ?? defaults),
          subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
          updateSettings: (patch) =>
            Effect.suspend(() => {
              const settings = current ?? defaults;
              const next = { ...settings, ...patch };
              return settings.enableDeviceSupport === next.enableDeviceSupport &&
                settings.enableAgentDeviceAccess === next.enableAgentDeviceAccess &&
                settings.deviceOnboardingCompleted === next.deviceOnboardingCompleted
                ? Effect.void
                : replace(next);
            }),
        }),
      );
    }),
  );

export const devices = <E, R>(secrets: Layer.Layer<DeviceSecrets, E, R>) =>
  DeviceServiceModule.layer.pipe(
    Layer.provide(secrets),
    Layer.provide(DeviceNet.layer),
    Layer.provide(ProcessRunner.layer),
  );

const idleGraceMillis = 30_000;
const leaseAttachTimeout = "10 seconds";
const shutdownReleaseBudget = "1 second";
const decodeConfiguration = Schema.decodeUnknownEffect(DeviceConfiguration);
const encodeEndpoint = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

class DeviceServerNotReadyError extends Schema.TaggedError<DeviceServerNotReadyError>()(
  "DeviceServerNotReadyError",
  { cause: Schema.Defect() },
) {
  override get message() {
    return "Another device server held the lock for 15 seconds without answering";
  }
}

export interface DeviceSettingsPush {
  readonly settings: DeviceConfiguration;
  readonly initial: boolean;
}

export interface DeviceTransportOptions {
  readonly version: string;
  readonly device: DeviceService["Service"];
  readonly applySettings: (push: DeviceSettingsPush) => Effect.Effect<void>;
  readonly connectRpc: (threads: ReadonlySet<ThreadId>) => Effect.Effect<void, never, Scope.Scope>;
  readonly configure: (
    payload: unknown,
  ) => Effect.Effect<McpSchema.CallToolResult, McpSchema.InvalidParams | McpSchema.InternalError>;
  readonly token: string;
  readonly hostToken: string;
  readonly isHost: (id: string) => boolean | undefined;
  readonly open: (
    id: string,
    workspaceRoot: string | undefined,
    host: boolean,
    owner: string | undefined,
  ) => Effect.Effect<void>;
  readonly attach: (id: string) => boolean;
  readonly probed: Effect.Effect<void>;
  readonly caller: (id: string | undefined) => DeviceCaller["Service"];
  readonly call: <A, E, R>(
    id: string | undefined,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  readonly close: (id: string) => Effect.Effect<void>;
  readonly release: (id: string) => Effect.Effect<void>;
  readonly stopping: Deferred.Deferred<void>;
}

export const DeviceOwnership = Context.Reference("@dotfiles/device/DeviceOwnership", {
  defaultValue: () => holdServerOwnershipLock,
});

interface DeviceSession {
  readonly workspaceRoot: string | undefined;
  readonly host: boolean;
  readonly thread: string;
  readonly hasOwner: boolean;
  readonly calls: Set<Fiber.Fiber<unknown, unknown>>;
  readonly attachResolved: Deferred.Deferred<void>;
  lease: DeviceLease;
}

const isLiveLease = (lease: DeviceLease) => lease.kind === "pending" || lease.kind === "leased";

export const serveDevice = Effect.fn("serveDevice")(function* <E, R>(
  deviceLayer: Layer.Layer<DeviceService, E, R>,
  config: DeviceServerOptions,
) {
  const deviceAccessOff = () => new DeviceToolUnavailableError({ reason: config.accessOffReason });
  const pid = yield* ProcessId;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const endpoint = yield* deviceEndpointPath(config.stateDir);
  const directory = path.dirname(endpoint);
  yield* ensureDeviceDirectory(config.stateDir, directory);
  const holdOwnership = yield* DeviceOwnership;
  const acquired = yield* holdOwnership(path.join(directory, "server-owner.sqlite")).pipe(
    Effect.as(true),
    Effect.catchTags({
      ServerAlreadyRunningError: (cause) =>
        readDeviceEndpoint(endpoint).pipe(
          Effect.mapError(() => new DeviceServerNotReadyError({ cause })),
          Effect.as(false),
        ),
    }),
    Effect.retry({
      while: (error) => error._tag === "DeviceServerNotReadyError",
      schedule: Schedule.spaced("100 millis").pipe(Schedule.upTo({ duration: "15 seconds" })),
    }),
  );
  if (!acquired) return;
  const random = yield* SecureRandom.SecureRandom;
  const token = `${yield* random.uuidV4()}${yield* random.uuidV4()}`;
  const hostToken = `${yield* random.uuidV4()}${yield* random.uuidV4()}`;
  const configuration = yield* Layer.build(standaloneConfigurationLayer(config));
  const store = Context.get(configuration, StandaloneConfiguration);
  const device = Context.get(
    yield* Layer.build(deviceLayer.pipe(Layer.provide(Layer.succeedContext(configuration)))),
    DeviceService,
  );
  const scope = yield* Effect.scope;
  const releases = yield* FiberSet.make();
  const sessions = new Map<string, DeviceSession>();
  const activeSession = (id: string | undefined) => {
    const session = id === undefined ? undefined : sessions.get(id);
    return session !== undefined && isLiveLease(session.lease) ? session : undefined;
  };
  const stopping = yield* Deferred.make<void>();
  const threadLeases = new Set<DeviceSession>();
  const threadCloses = new Map<string, Deferred.Deferred<void>>();
  const release = (
    id: string,
    session: DeviceSession | undefined,
    reason: LeaseEnd,
    callsDrained?: Deferred.Deferred<void>,
  ) =>
    Effect.suspend(() => {
      if (session === undefined || sessions.get(id) !== session) return Effect.undefined;
      const state = session.lease;
      if (!isLiveLease(state)) return Effect.undefined;
      const closing =
        state.kind === "pending"
          ? deviceLeaseTransitions.pending.endRequested(undefined, state)
          : deviceLeaseTransitions.leased.endRequested(undefined, state, reason);
      if (closing.kind !== "closing") return Effect.undefined;
      session.lease = closing;
      Deferred.doneUnsafe(session.attachResolved, Effect.void);
      const closeThread = Effect.uninterruptibleMask((restore) =>
        Effect.suspend(() => {
          threadLeases.delete(session);
          if (threadLeases.values().some((other) => other.thread === session.thread)) {
            return Effect.void;
          }
          const finished = Deferred.makeUnsafe<void>();
          threadCloses.set(session.thread, finished);
          return restore(device.close({ threadId: ThreadId.make(session.thread) })).pipe(
            Effect.ensuring(
              Effect.sync(() => threadCloses.delete(session.thread)).pipe(
                Effect.andThen(Deferred.succeed(finished, undefined)),
              ),
            ),
          );
        }),
      );
      return Fiber.interruptAll(session.calls).pipe(
        Effect.andThen(
          session.hasOwner
            ? (callsDrained === undefined
                ? Effect.void
                : Deferred.succeed(callsDrained, undefined)
              ).pipe(
                Effect.andThen(Deferred.await(stopping).pipe(Effect.timeoutOption("10 seconds"))),
                Effect.andThen(closeThread),
              )
            : closeThread,
        ),
        Effect.ignore({ log: true }),
        Effect.ensuring(
          Clock.currentTimeMillis.pipe(
            Effect.map((now) => {
              session.lease = deviceLeaseTransitions.closing.finished(undefined, closing);
              threadLeases.delete(session);
              if (sessions.get(id) === session) sessions.delete(id);
              if (sessions.size === 0) idleSince = now;
            }),
          ),
        ),
        FiberSet.run(releases),
      );
    }).pipe(Effect.uninterruptible);
  const close = Effect.fnUntraced(function* (id: string) {
    const callsDrained = yield* Deferred.make<void>();
    const session = sessions.get(id);
    const fiber = yield* release(id, session, "release", callsDrained);
    if (fiber === undefined) return;
    if (session?.hasOwner) {
      yield* Effect.raceFirst(Deferred.await(callsDrained), Fiber.await(fiber));
    } else {
      yield* Fiber.await(fiber);
    }
  });
  const apply = Effect.fnUntraced(function* (settings: DeviceConfiguration) {
    const previous = yield* store.current;
    yield* store.replace(settings);
    if (
      previous?.enableDeviceSupport !== settings.enableDeviceSupport ||
      previous?.enableAgentDeviceAccess !== settings.enableAgentDeviceAccess ||
      previous?.deviceOnboardingCompleted !== settings.deviceOnboardingCompleted
    ) {
      yield* device.configure(
        {
          enabled: settings.enableDeviceSupport,
          ...(previous?.enableAgentDeviceAccess === settings.enableAgentDeviceAccess
            ? {}
            : { agentAccessEnabled: settings.enableAgentDeviceAccess }),
          onboardingCompleted: settings.deviceOnboardingCompleted,
        },
        { refreshDevices: false },
      );
    }
  });
  const reconcile = Effect.fnUntraced(function* (settings: DeviceConfiguration) {
    yield* store.replace(settings);
    const state = yield* device.state;
    const agentAccessDiffers = state.agentAccessEnabled !== settings.enableAgentDeviceAccess;
    if (
      (state.hostStatus !== "disabled") !== settings.enableDeviceSupport ||
      agentAccessDiffers ||
      state.onboardingCompleted !== settings.deviceOnboardingCompleted
    ) {
      yield* device.configure(
        {
          enabled: settings.enableDeviceSupport,
          ...(agentAccessDiffers ? { agentAccessEnabled: settings.enableAgentDeviceAccess } : {}),
          onboardingCompleted: settings.deviceOnboardingCompleted,
        },
        { refreshDevices: false },
      );
    }
  });
  let rpcConnections = 0;
  const hasRpcConnections = () => rpcConnections > 0;
  const refresh = (force?: boolean) =>
    store.lock.withPermit(
      Effect.suspend(() =>
        hasRpcConnections() ? Effect.undefined : store.readSourceChange(force),
      ).pipe(
        Effect.flatMap((settings) => (settings === undefined ? Effect.void : apply(settings))),
        Effect.uninterruptible,
      ),
    );
  let idleSince = yield* Clock.currentTimeMillis;
  const refreshFromSource = refresh(true).pipe(
    Effect.catch(() => Effect.logWarning("Could not refresh device configuration.")),
  );
  yield* store.sourceChanges.pipe(
    Stream.runForEach(() => refreshFromSource),
    Effect.forkScoped,
  );
  const rpcIdle = yield* Deferred.make<void>();
  const port = yield* listenForDeviceMcp(
    {
      version: config.version,
      device,
      applySettings: ({ settings, initial }) =>
        store.lock.withPermit(
          (initial ? reconcile(settings) : store.replace(settings)).pipe(
            Effect.catch(() => Effect.logWarning("Could not apply the device configuration.")),
            Effect.uninterruptible,
          ),
        ),
      connectRpc: (threads) =>
        Effect.acquireRelease(
          store.lock.withPermit(
            Effect.sync(() => {
              rpcConnections++;
            }),
          ),
          () =>
            Effect.forEach(
              threads,
              (threadId) => device.close({ threadId }).pipe(Effect.ignore({ log: true })),
              { discard: true },
            ).pipe(
              Effect.ensuring(
                Effect.suspend(() => {
                  rpcConnections--;
                  if (hasRpcConnections()) return Effect.void;
                  return sessions.size === 0
                    ? Deferred.succeed(stopping, undefined).pipe(
                        Effect.andThen(Deferred.succeed(rpcIdle, undefined)),
                      )
                    : refreshFromSource;
                }),
              ),
            ),
        ),
      configure: (payload) =>
        decodeConfiguration(payload, { onExcessProperty: "error" }).pipe(
          Effect.mapError(
            () =>
              new McpSchema.InvalidParams({
                message: "Invalid device configuration. Check the required fields and their types.",
              }),
          ),
          Effect.flatMap((settings) =>
            store.lock.withPermit(
              apply(settings).pipe(
                Effect.mapError(
                  () =>
                    new McpSchema.InternalError({
                      message: "Could not apply the device configuration.",
                    }),
                ),
                Effect.uninterruptible,
              ),
            ),
          ),
          Effect.as({
            content: [{ type: "text" as const, text: "Device configuration applied." }],
          }),
        ),
      token,
      hostToken,
      isHost: (id) => activeSession(id)?.host,
      probed: Clock.currentTimeMillis.pipe(
        Effect.map((now) => {
          if (sessions.size === 0) idleSince = now;
        }),
      ),
      attach: (id) => {
        const session = sessions.get(id);
        if (session?.lease.kind !== "pending") return false;
        session.lease = deviceLeaseTransitions.pending.attached(undefined, session.lease);
        Deferred.doneUnsafe(session.attachResolved, Effect.void);
        return true;
      },
      call: (id, effect) =>
        Effect.suspend(() => {
          const session = activeSession(id);
          if (session === undefined) return effect;
          return Effect.forkChild(
            Effect.uninterruptibleMask((restore) =>
              Effect.withFiber((fiber) => {
                if (!isLiveLease(session.lease)) return Effect.interrupt;
                session.calls.add(fiber);
                return restore(effect).pipe(
                  Effect.ensuring(Effect.sync(() => session.calls.delete(fiber))),
                );
              }),
            ),
          ).pipe(Effect.flatMap(Fiber.join));
        }),
      caller: (id) => ({
        workspaceRoot: Effect.fn("DeviceCaller.workspaceRoot")((threadId) =>
          Effect.sync(() => {
            const caller = activeSession(id);
            if (caller !== undefined && caller.thread === threadId) {
              return caller.workspaceRoot;
            }
            return [...sessions.values()].findLast(
              (session) => session.thread === threadId && isLiveLease(session.lease),
            )?.workspaceRoot;
          }),
        ),
        requireDeviceAccess: refresh().pipe(
          Effect.mapError(() => deviceAccessOff()),
          Effect.andThen(store.current),
          Effect.flatMap((settings) => {
            if (settings === undefined) {
              return Effect.fail(
                new DeviceToolUnavailableError({
                  reason:
                    "Agent device access is turned off until a host configures the device server.",
                }),
              );
            }
            const session = activeSession(id);
            return session !== undefined && deviceAccessWithoutProject(settings)
              ? Effect.succeed(ThreadId.make(session.thread))
              : Effect.fail(deviceAccessOff());
          }),
        ),
      }),
      open: (id, workspaceRoot, host, owner) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const thread = owner ?? id;
            let closing = threadCloses.get(thread);
            while (closing !== undefined) {
              yield* restore(Deferred.await(closing));
              closing = threadCloses.get(thread);
            }
            if (activeSession(id) !== undefined) return;
            const session: DeviceSession = {
              workspaceRoot,
              host,
              thread,
              hasOwner: owner !== undefined,
              calls: new Set(),
              attachResolved: Deferred.makeUnsafe<void>(),
              lease: PENDING_LEASE,
            };
            sessions.set(id, session);
            threadLeases.add(session);
            yield* Deferred.await(session.attachResolved).pipe(
              Effect.timeoutOrElse({
                duration: leaseAttachTimeout,
                orElse: () => release(id, session, "timeout"),
              }),
              Effect.forkIn(scope),
            );
          }),
        ),
      close,
      release: (id) => Effect.asVoid(release(id, sessions.get(id), "release")),
      stopping,
    },
    config.routes,
  );
  yield* Effect.addFinalizer(() =>
    Deferred.succeed(stopping, undefined).pipe(
      Effect.andThen(
        Effect.suspend(() =>
          Effect.forEach(sessions, ([id, session]) => release(id, session, "release"), {
            discard: true,
          }),
        ),
      ),
      Effect.andThen(FiberSet.awaitEmpty(releases)),
      Effect.timeout(shutdownReleaseBudget),
      Effect.ignore,
      Effect.andThen(FiberSet.clear(releases)),
    ),
  );
  idleSince = yield* Clock.currentTimeMillis;
  const temporary = `${endpoint}.${pid}.tmp`;
  yield* Effect.addFinalizer(() =>
    fs.remove(endpoint, { force: true }).pipe(Effect.ignore({ log: true })),
  );
  yield* Effect.addFinalizer(() =>
    fs.remove(temporary, { force: true }).pipe(Effect.ignore({ log: true })),
  );
  const published: DeviceEndpoint = {
    pid: pid,
    port,
    token,
    hostToken,
    version: config.version,
  };
  yield* fs.writeFileString(temporary, yield* encodeEndpoint(published), {
    mode: 0o600,
    flag: "wx",
  });
  yield* fs.rename(temporary, endpoint);
  yield* Effect.raceFirst(
    Deferred.await(rpcIdle),
    Effect.gen(function* () {
      while (
        hasRpcConnections() ||
        sessions.size > 0 ||
        (yield* Clock.currentTimeMillis) - idleSince < idleGraceMillis
      ) {
        yield* Effect.sleep("100 millis");
      }
    }),
  );
});
