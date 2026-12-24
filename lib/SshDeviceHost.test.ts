import { deviceRuntime } from "./internal/HostProcess.test-support.ts";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import type * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import { layerTest, simulatedNetwork } from "./DeviceEnvironment.test-support.ts";
import * as DeviceHost from "./DeviceHost.ts";
import * as HostProcess from "./internal/HostProcess.ts";
import * as ProcessRunner from "./internal/processRunner.ts";
import * as SshDeviceHost from "./SshDeviceHost.ts";

const FORWARDS_HELD = "t3-device-forwards-held\n";

const miseRunner = (entry: string, code = 0): ProcessRunner.ProcessRunner["Service"] => ({
  run: ({command, args, extendEnv}) => command !== "mise" || args.join(" ") !== "which agent-device.mjs" || extendEnv !== false ? Effect.die(new Error(`Unexpected lookup: ${command} ${args.join(" ")}`)) : Effect.succeed({ code: ChildProcessSpawner.ExitCode(code), stdout: entry ? `${entry}\n` : "", stderr: "", timedOut: false, stdoutTruncated: false, stderrTruncated: false, stdoutInvalidUtf8: false, stderrInvalidUtf8: false }),
});

const agentInstallation = Layer.effect(ProcessRunner.ProcessRunner, Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped();
  const entry = `${root}/bin/agent-device.mjs`;
  yield* fs.makeDirectory(`${root}/bin`);
  yield* fs.writeFileString(entry, "");
  yield* fs.writeFileString(`${root}/package.json`, '{"version":"9.0.0"}');
  return miseRunner(entry);
}));

it.effect("probe: reports the install hint before contacting SSH when mise cannot resolve agent-device", () =>
  Effect.gen(function* () {
    const home = yield* FileSystem.FileSystem.use((fs) => fs.makeTempDirectoryScoped());
    const error = yield* SshDeviceHost.probe({kind: "ssh", id: "test", label: "Test", target: "test.example"}, "owner").pipe(
      Effect.provide(layerTest(home)),
      Effect.provideService(ProcessRunner.ProcessRunner, miseRunner("", 1)),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, ChildProcessSpawner.make(() => Effect.die("Unexpected SSH command"))),
      Effect.flip,
    );
    expect(error.cause).toMatchObject({_tag:"DeviceToolchainInstallError", message:"Install agent-device with mise: run `mise install`"});
  }).pipe(Effect.scoped, Effect.provide(deviceRuntime)),
);

it.effect("preserves installed status after probes and cleans failed agent activation", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    const packageDir = `${home}/agent`;
    const entry = `${packageDir}/bin/agent-device.mjs`;
    yield* fs.makeDirectory(`${packageDir}/bin`, { recursive: true });
    yield* fs.writeFileString(entry, "");
    const version = "9.0.0";
    yield* fs.writeFileString(`${packageDir}/package.json`, JSON.stringify({version}));
    const modes: string[] = [];

    const owners: string[] = [];
    const tunnelArgs: string[][] = [];
    const tunnelStdins: ChildProcess.CommandOptions["stdin"][] = [];
    const commandArgs: string[][] = [];
    let forwards = 0;
    let uploads = 0;
    let failForward = true;
    let rejectConfig = true;
    const releases: Array<string | undefined> = [];
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (command._tag !== "StandardCommand" || !["ssh", "tar"].includes(command.command)) return yield* Effect.die("Unexpected command");
        const forwarding = command.args.includes("-L");
        (forwarding ? tunnelArgs : commandArgs).push(command.args.map(String));
        if (forwarding) tunnelStdins.push(command.options.stdin);
        let output = "";
        let exitCode = 0;
        if (command.command === "tar") {
          expect(command.args).toEqual([
            ...((yield* HostProcess.Platform) === "darwin" ? ["--no-mac-metadata"] : []),
            "-czf", "-", "-C", yield* fs.realPath(packageDir), ".",
          ]);
          expect(command.options.env).toEqual({COPYFILE_DISABLE: "1"});
          expect(command.options.extendEnv).toBe(true);
          output = "package archive";
        } else if (forwarding) {
          if (failForward)
 {
            failForward = false;
            return yield* PlatformError.systemError({
              _tag: "AlreadyExists",
              module: "ChildProcess",
              method: "spawn",
              description: "Port already bound",
            });
          }
          forwards++;
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              forwards--;
            }),
          );
          output = FORWARDS_HELD;
        } else {
          const stdin = command.options.stdin;
          if (
            !stdin ||
            typeof stdin !== "object" ||
            !("stream" in stdin) ||
            !Stream.isStream(stdin.stream)
          )
            return yield* Effect.die("Missing script");
          const script = yield* stdin.stream.pipe(
            Stream.decodeText(),
            Stream.runFold(
              () => "",
              (a, b) => a + b,
            ),
          );
          const last = String(command.args.at(-1) ?? "");
          const remote = last.includes('const mode = "agent-start"') ? last : script;
          if (remote !== script) {
            expect(script).toBe("package archive");
            uploads++;
          }
          const mode = /const mode = "([^"]+)"/.exec(remote)?.[1] ?? "";

          if (mode && mode !== "stop") expect(remote).toContain(`const agentVersion = ${JSON.stringify(version)}`);
          modes.push(mode);
          owners.push(/const owner = "([^"]+)"/.exec(remote)?.[1] ?? "");
          output = JSON.stringify({
            nodePath: "/node",
            platforms: [{ platform: "ios", available: true }],
            hubPort: 1234,
            hubToken: "hub-token",
            helpers: { serveSimAxSettings: null, serveSimCli: null },
            ...(mode === "agent-start"
              ? { daemonPort: 1235, token: "fixture", entryPath: "/agent.mjs" }
              : {}),
          });
          if (mode === "") {
            output = `${"verbose-prefix ".repeat(400)}PANIC: emulator SDK is broken\n`;
            exitCode = 1;
          }
        }
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(123),
          stdout: Stream.make(new TextEncoder().encode(output)),
          stderr: Stream.empty,
          all: Stream.empty,
          exitCode: forwarding
            ? Effect.never
            : Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
          isRunning: Effect.succeed(forwarding),
          kill: () => Effect.void,
          stdin: Sink.drain,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
      }),
    );
    const host = yield* SshDeviceHost.make(
      { kind: "ssh", id: "test", label: "Test", target: "test.example" },
      () =>
        rejectConfig
          ? Effect.fail(
              new DeviceHost.DeviceHostError({
                hostId: "test",
                step: "configuring agent access",
                cause: new Error("fixture failure"),
              }),
            )
          : Effect.void,
    ).pipe(
      Effect.provide(Layer.mergeAll(layerTest(home), simulatedNetwork)),
      Effect.provideService(ProcessRunner.ProcessRunner, miseRunner(entry)),

      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.sync(() => {
            if (!request.url.endsWith("/rpc"))
              return HttpClientResponse.fromWeb(request, new Response("ok"));
            releases.push(request.headers.authorization);
            return HttpClientResponse.fromWeb(request, Response.json({ result: { ok: true } }));
          }),
        ),
      ),
    );
    yield* host.ensureReady(() => Effect.void);
    yield* SshDeviceHost.probe({
      kind: "ssh",
      id: "test",
      label: "Test",
      target: "test.example",
    }).pipe(
      Effect.provide(layerTest(home)),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(ProcessRunner.ProcessRunner, miseRunner(entry)),
    );
    expect(new Set(owners).size).toBe(1);
    expect(owners[0]).toMatch(/^[a-f0-9]{24}$/);
    expect(forwards).toBe(1);
    expect(modes.filter((mode) => mode === "start")).toHaveLength(2);
    const ready = yield* host.current;
    expect(ready).not.toBeNull();
    if (ready) {
      const failed = yield* ready.run("emulator", ["-list-avds"]);
      expect(failed.code).toBe(1);
      expect(failed.stdout).toMatch(/^\[truncated\]/);
      expect(failed.stderr).toBe(failed.stdout.trim());
      expect(failed.stderr).toMatch(/PANIC: emulator SDK is broken$/);
    }
    yield* host.platformAvailability("ios");
    expect((yield* host.summary).hubInstalled).toBe(true);
    const failed = yield* host.ensureAgentReady(() => Effect.void).pipe(Effect.result);
    expect(failed._tag).toBe("Failure");
    expect(forwards).toBe(0);
    expect(modes.at(-1)).toBe("stop-agent");
    expect(yield* host.current).toBeNull();
    rejectConfig = false;
    yield* host.ensureAgentReady(() => Effect.void);
    yield* host.platformAvailability("ios");
    expect((yield* host.summary).agentDeviceInstalled).toBe(true);
    expect(uploads).toBe(2);
    // Close releases agent sessions through the forwarded daemon.
    const agentReady = yield* host.current;
    yield* agentReady!.releaseAgentSession!("t3-session", "device");
    expect(releases).toEqual(["Bearer fixture"]);
    yield* host.stopAgent;
    expect(forwards).toBe(1);
    const multiplexingOff = ["ControlMaster=no", "ControlPath=none", "ControlPersist=no"];
    expect(tunnelArgs.length).toBeGreaterThan(0);
    for (const args of tunnelArgs) {
      for (const option of [...multiplexingOff, "ClearAllForwardings=no", "ExitOnForwardFailure=yes"]) {
        const index = args.indexOf(option);
        expect(index).toBeGreaterThan(0);
        expect(args[index - 1]).toBe("-o");
      }
      // The tunnel lives only as long as the server holds the write end of its stdin.
      expect(args).not.toContain("-N");
      const remote = args.slice(args.indexOf("test.example") + 1);
      expect(remote.slice(0, 3)).toEqual(["exec", "sh", "-c"]);
      expect(remote[3]).toContain("echo t3-device-forwards-held;");
      expect(remote[3]).toContain("done; kill $connection; kill $$");
      expect(remote[3]).toMatch(/kill \$PPID'$/);
    }
    expect(tunnelStdins).toHaveLength(tunnelArgs.length);
    for (const stdin of tunnelStdins) {
      if (!Stream.isStream(stdin)) return yield* Effect.die("Missing heartbeat");
      const beat = yield* stdin.pipe(Stream.decodeText(), Stream.runHead);
      expect(Option.getOrNull(beat)).toBe("\n");
    }
    expect(commandArgs.length).toBeGreaterThan(0);
    for (const args of commandArgs) {
      for (const option of multiplexingOff) expect(args).not.toContain(option);
    }
    yield* host.stop;
    expect(forwards).toBe(0);
  }).pipe(Effect.scoped, Effect.provide(agentInstallation), Effect.provide(deviceRuntime)),
);

it.effect.each([false, true])(
  "does not publish a dead SSH forward (confirmed=%s)",
  (confirmed) =>
    Effect.gen(function* () {
      const home = yield* FileSystem.FileSystem.use((fs) => fs.makeTempDirectoryScoped());
      let forwardSpawns = 0;
      let forwardCloses = 0;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (command._tag !== "StandardCommand" || !["ssh", "tar"].includes(command.command)) return yield* Effect.die("Unexpected command");
          const forwarding = command.args.includes("-L");
          if (forwarding) {
            forwardSpawns++;
            yield* Effect.addFinalizer(() => Effect.sync(() => { forwardCloses++; }));
          }
          const output = forwarding
            ? confirmed ? FORWARDS_HELD : `banner ${FORWARDS_HELD}`
            : JSON.stringify({
                nodePath: "/node",
                platforms: [{ platform: "ios", available: true }],
                hubPort: 1234,
                hubToken: "hub-token",
                helpers: { serveSimAxSettings: null, serveSimCli: null },
              });
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(123),
            stdout: Stream.make(new TextEncoder().encode(output)),
            stderr: Stream.empty,
            all: Stream.empty,
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(forwarding ? 255 : 0)),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            stdin: Sink.drain,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void),
          });
        }),
      );
      const requests: string[] = [];
      const statuses: string[] = [];
      const host = yield* SshDeviceHost.make(
        { kind: "ssh", id: "test", label: "Test", target: "test.example" },
        undefined,
        (status) => Effect.sync(() => { statuses.push(status); }),
      ).pipe(
        Effect.provide(Layer.mergeAll(layerTest(home), simulatedNetwork)),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.sync(() => {
              requests.push(request.url);
              return HttpClientResponse.fromWeb(request, new Response("ok"));
            }),
          ),
        ),
      );
      const result = yield* host.ensureReady(() => Effect.void).pipe(Effect.result);
      expect(requests).toEqual([]);
      expect(result._tag).toBe("Failure");
      expect(statuses).not.toContain("ready");
      expect(yield* host.current).toBeNull();
      expect(forwardSpawns).toBe(3);
      expect(forwardCloses).toBe(3);
    }).pipe(
      Effect.scoped,
      Effect.provide(agentInstallation),
      Effect.provide(deviceRuntime),
    ),
);

it.effect.each(["during probe", "after probe", "writing agent config", "after writing agent config", "during ready status", "after ready status"] as const)(
  "ensureReady: rejects a forward lost %s",
  (stage) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const entry = `${home}/bin/agent-device.mjs`;
      yield* fs.makeDirectory(`${home}/bin`);
      yield* fs.writeFileString(entry, "");
      yield* fs.writeFileString(`${home}/package.json`, '{"version":"9.0.0"}');
      const log = "Connection to test.example closed by remote host.";
      const statuses: string[] = [];
      const requests: string[] = [];
      const withAgent = stage === "writing agent config" || stage === "after writing agent config";
      let failForward = !withAgent;
      let interrupted = 0;
      const recordInterrupt = Effect.sync(() => { interrupted++; });
      let forwards = 0;
      let running = true;
      let exit = yield* Deferred.make<void>();
      let stderr = yield* Deferred.make<string>();
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (command._tag !== "StandardCommand" || !["ssh", "tar"].includes(command.command)) return yield* Effect.die("Unexpected command");
          const forwarding = command.args.includes("-L");
          if (forwarding) {
            forwards++;
            yield* Effect.addFinalizer(() => Effect.sync(() => { forwards--; }));
            running = true;
            exit = yield* Deferred.make<void>();
            stderr = yield* Deferred.make<string>();
          }
          const output = forwarding ? FORWARDS_HELD : command.command === "tar" ? "archive" : JSON.stringify({
            nodePath: "/node",
            platforms: [{ platform: "ios", available: true }],
            hubPort: 1234,
            hubToken: "hub-token",
            helpers: { serveSimAxSettings: null, serveSimCli: null },
            ...(failForward && withAgent
              ? { daemonPort: 1235, token: "fixture", entryPath: "/agent.mjs" }
              : {}),
          });
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(123),
            stdout: Stream.make(new TextEncoder().encode(output)),
            stderr: forwarding
              ? Stream.fromEffect(Deferred.await(stderr).pipe(Effect.map((line) => new TextEncoder().encode(line))))
              : Stream.empty,
            all: Stream.empty,
            exitCode: forwarding
              ? Deferred.await(exit).pipe(Effect.as(ChildProcessSpawner.ExitCode(255)))
              : Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            isRunning: Effect.sync(() => forwarding && running),
            kill: () => Effect.void,
            stdin: Sink.drain,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void),
          });
        }),
      );
      const host = yield* SshDeviceHost.make(
        { kind: "ssh", id: "test", label: "Test", target: "test.example" },
        () => Effect.gen(function* () {
          running = false;
          if (stage === "writing agent config") {
            yield* Deferred.succeed(exit, undefined);
            yield* Effect.yieldNow;
          }
        }).pipe(Effect.onInterrupt(() => recordInterrupt)),
        (status) => Effect.gen(function* () {
          if (status === "ready") {
            if (stage === "during ready status") {
              running = false;
              yield* Deferred.succeed(exit, undefined);
              return yield* Effect.never;
            }
            if (stage === "after ready status") running = false;
          }
          statuses.push(status);
        }).pipe(Effect.onInterrupt(() => recordInterrupt)),
      ).pipe(
        Effect.provide(Layer.mergeAll(layerTest(home), simulatedNetwork)),
        Effect.provideService(ProcessRunner.ProcessRunner, miseRunner(entry)),

        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(HttpClient.HttpClient, HttpClient.make((request) => Effect.gen(function* () {
          requests.push(new URL(request.url).pathname);
          if (stage === "during probe") {
            yield* Deferred.succeed(stderr, log);
            yield* Effect.yieldNow;
            running = false;
            yield* Deferred.succeed(exit, undefined);
            yield* Effect.yieldNow;
          }
          if (stage === "after probe") running = false;
          return HttpClientResponse.fromWeb(request, new Response("ok"));
        }).pipe(Effect.onInterrupt(() => recordInterrupt)))),
      );
      if (!failForward) {
        yield* host.ensureReady(() => Effect.void);
        failForward = true;
        statuses.length = 0;
        requests.length = 0;
      }
      const activate = withAgent
        ? host.ensureAgentReady(() => Effect.void)
        : host.ensureReady(() => Effect.void);
      const result = yield* activate.pipe(Effect.result);
      expect(interrupted).toBe(["during probe", "writing agent config", "during ready status"].includes(stage) ? 3 : 0);

      expect(requests).toContain("/readyz");
      expect(result).toMatchObject({ _tag: "Failure", failure: {
        step: "waiting for SSH forward",
        cause: { message: stage === "during probe" ? log : "SSH exited and released its forwarded ports." },
      } });
      if (stage === "after ready status") expect(statuses.filter((status) => status === "ready")).toHaveLength(3);
      else expect(statuses).not.toContain("ready");
      expect(yield* host.current).toBeNull();
      expect(forwards).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(deviceRuntime)),
);

it.effect("releases the forward of a bootstrap interrupted before its hub answered", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    const probing = yield* Deferred.make<void>();
    let holdReadiness = true;
    let forwards = 0;
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        const forwarding = command._tag === "StandardCommand" && command.args.includes("-L");
        if (forwarding) {
          forwards++;
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              forwards--;
            }),
          );
        }
        const output = forwarding
          ? FORWARDS_HELD
          : JSON.stringify({
              nodePath: "/node",
              platforms: [{ platform: "ios", available: true }],
              hubPort: 1234,
              hubToken: "hub-token",
              helpers: { serveSimAxSettings: null, serveSimCli: null },
            });
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(123),
          stdout: Stream.make(new TextEncoder().encode(output)),
          stderr: Stream.empty,
          all: Stream.empty,
          exitCode: forwarding ? Effect.never : Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          isRunning: Effect.succeed(forwarding),
          kill: () => Effect.void,
          stdin: Sink.drain,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
      }),
    );
    const publishing = yield* Deferred.make<void>();
    let holdReadyStatus = false;
    const host = yield* SshDeviceHost.make(
      {
        kind: "ssh",
        id: "test",
        label: "Test",
        target: "test.example",
      },
      undefined,
      (status) =>
        status === "ready" && holdReadyStatus
          ? Deferred.succeed(publishing, undefined).pipe(Effect.andThen(Effect.never))
          : Effect.void,
    ).pipe(
      Effect.provide(Layer.mergeAll(layerTest(home), simulatedNetwork)),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.gen(function* () {
            if (holdReadiness) {
              yield* Deferred.succeed(probing, undefined);
              return yield* Effect.never;
            }
            return HttpClientResponse.fromWeb(request, new Response("ok"));
          }),
        ),
      ),
    );
    const first = yield* host.ensureReady(() => Effect.void).pipe(Effect.forkChild);
    yield* Deferred.await(probing);
    yield* Fiber.interrupt(first);
    expect(forwards).toBe(0);
    holdReadiness = false;
    yield* host.ensureReady(() => Effect.void);
    yield* host.stop;
    expect(forwards).toBe(0);
    holdReadyStatus = true;
    const second = yield* host.ensureReady(() => Effect.void).pipe(Effect.forkChild);
    yield* Deferred.await(publishing);
    yield* Fiber.interrupt(second);
    holdReadyStatus = false;
    yield* host.ensureReady(() => Effect.void);
    expect(forwards).toBe(1);
    yield* host.stop;
    expect(forwards).toBe(0);
  }).pipe(Effect.scoped, Effect.provide(agentInstallation), Effect.provide(deviceRuntime)),
);

it.effect.each([{ ios: true }, { ios: false }])("probes for Android only until the host reports it: %o", ({ ios }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    const modes: string[] = [];
    let androidInstalled = false;
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (command._tag !== "StandardCommand" || !["ssh", "tar"].includes(command.command)) return yield* Effect.die("Unexpected command");
        const forwarding = command.args.includes("-L");
        let output = FORWARDS_HELD;
        if (!forwarding) {
          const stdin = command.options.stdin;
          const script =
            stdin && typeof stdin === "object" && "stream" in stdin && Stream.isStream(stdin.stream)
              ? yield* stdin.stream.pipe(
                  Stream.decodeText(),
                  Stream.runFold(
                    () => "",
                    (a, b) => a + b,
                  ),
                )
              : "";
          const mode = /const mode = "([^"]+)"/.exec(script)?.[1] ?? "";
          const simctl = mode === "" && String(command.args.at(-1)).includes("simctl");
          modes.push(simctl ? "simctl" : mode);
          output =
            mode === ""
              ? simctl
                ? '{"devices":{}}'
                : "Pixel_8\n"
              : JSON.stringify({
                  nodePath: "/node",
                  platforms: [
                    { platform: "ios", available: ios },
                    { platform: "android", available: androidInstalled },
                  ],
                  hubPort: 1234,
                  hubToken: "hub-token",
                  helpers: { serveSimAxSettings: null, serveSimCli: null },
                });
        }
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(123),
          stdout: Stream.make(new TextEncoder().encode(output)),
          stderr: Stream.empty,
          all: Stream.empty,
          exitCode: forwarding ? Effect.never : Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          isRunning: Effect.succeed(forwarding),
          kill: () => Effect.void,
          stdin: Sink.drain,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
      }),
    );
    const host = yield* SshDeviceHost.make({
      kind: "ssh",
      id: "test",
      label: "Test",
      target: "test.example",
    }).pipe(
      Effect.provide(Layer.mergeAll(layerTest(home), simulatedNetwork)),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(
                request.url.endsWith("/api/devices")
                  ? JSON.stringify({ simulators: [], emulators: [] })
                  : "ok",
              ),
            ),
          ),
        ),
      ),
    );
    const ready = yield* host.ensureReady(() => Effect.void);
    const androidNames = ready.devices.list.pipe(
      Effect.map((list) =>
        list.devices.filter((device) => device.platform === "android").map((device) => device.name),
      ),
    );

    const listing = (...rest: string[]) => [...(ios ? ["simctl"] : []), ...rest];
    modes.splice(0);

    expect(yield* androidNames).toEqual([]);
    expect(modes.splice(0)).toEqual(listing("probe"));
    expect(yield* androidNames).toEqual([]);
    expect(modes.splice(0)).toEqual(listing("probe"));

    // The SDK appears after connecting, so the next listing still probes the host.
    androidInstalled = true;
    expect(yield* androidNames).toEqual(["Pixel_8"]);
    expect(modes.splice(0)).toEqual(listing("probe", ""));

    // Android is now known to be available, so listing never probes the host.
    expect(yield* androidNames).toEqual(["Pixel_8"]);
    expect(modes.splice(0)).toEqual(listing(""));

    androidInstalled = false;
    expect((yield* host.platformAvailability("android")).available).toBe(false);
    expect(modes.splice(0)).toEqual(["probe"]);
    expect(yield* androidNames).toEqual([]);
    expect(modes.splice(0)).toEqual(listing("probe"));

    androidInstalled = true;
    yield* host.inspect;
    expect(modes.splice(0)).toEqual(["probe"]);
    expect(yield* androidNames).toEqual(["Pixel_8"]);
    expect(modes.splice(0)).toEqual(listing(""));
    yield* host.stop;
  }).pipe(Effect.scoped, Effect.provide(agentInstallation), Effect.provide(deviceRuntime)),
);

it.effect(
  "keeps the SSH forward through slow health probes and reconnects once the hub stays down",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      let forwardSpawns = 0;
      const reconnected = yield* Deferred.make<void>();
      let hubAnswers = true;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (command._tag !== "StandardCommand" || !["ssh", "tar"].includes(command.command)) return yield* Effect.die("Unexpected command");
          const forwarding = command.args.includes("-L");
          // A fresh forward reaches a working hub again.
          if (forwarding && ++forwardSpawns > 1) {
            hubAnswers = true;
            yield* Deferred.succeed(reconnected, undefined);
          }
          const output = forwarding
            ? FORWARDS_HELD
            : JSON.stringify({
                nodePath: "/node",
                platforms: [{ platform: "ios", available: true }],
                hubPort: 1234,
                hubToken: "hub-token",
                helpers: { serveSimAxSettings: null, serveSimCli: null },
              });
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(123),
            stdout: Stream.make(new TextEncoder().encode(output)),
            stderr: Stream.empty,
            all: Stream.empty,
            exitCode: forwarding ? Effect.never : Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            isRunning: Effect.succeed(forwarding),
            kill: () => Effect.void,
            stdin: Sink.drain,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void),
          });
        }),
      );
      const host = yield* SshDeviceHost.make({
        kind: "ssh",
        id: "test",
        label: "Test",
        target: "test.example",
      }).pipe(
        Effect.provide(Layer.mergeAll(layerTest(home), simulatedNetwork)),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            hubAnswers
              ? Effect.succeed(HttpClientResponse.fromWeb(request, new Response("ok")))
              : Effect.never,
          ),
        ),
      );
      yield* host.ensureReady(() => Effect.void);
      expect(forwardSpawns).toBe(1);

      // A loaded host can miss a probe or two without being gone; the forward stays up.
      hubAnswers = false;
      yield* TestClock.adjust("30 seconds");
      hubAnswers = true;
      yield* TestClock.adjust("2 minutes");
      expect(forwardSpawns).toBe(1);

      // A hub that keeps missing probes is still replaced.
      hubAnswers = false;
      // Recovery reset the miss count, so two new misses do not reconnect yet.
      yield* TestClock.adjust("30 seconds");
      expect(forwardSpawns).toBe(1);
      yield* TestClock.adjust("30 seconds");
      yield* Deferred.await(reconnected);
      expect(forwardSpawns).toBe(2);
      yield* host.stop;
    }).pipe(
      Effect.scoped,
      Effect.provide(agentInstallation), Effect.provide(Layer.mergeAll(deviceRuntime, TestClock.layer())),
    ),
);

it.effect.each([
  {
    name: "a Windows PowerShell login shell",
    exitCode: 1,
    stderr: "sh : The term 'sh' is not recognized as the name of a cmdlet\r\n",
    shellEcho: "%OS%\r\nWindows_NT\r\n",
    nodePlatform: null,
    windows: true,
  },
  {
    name: "a Windows cmd login shell",
    exitCode: 1,
    stderr: "'sh' is not recognized as an internal or external command,\r\n",
    shellEcho: "Windows_NT $env:OS\r\n",
    nodePlatform: null,
    windows: true,
  },
  {
    name: "a Windows cmd login shell returning 9009",
    exitCode: 9009,
    stderr: "'sh' is not recognized as an internal or external command,\r\n",
    shellEcho: "Windows_NT $env:OS\r\n",
    nodePlatform: null,
    windows: true,
  },
  {
    name: "a Windows Git Bash login shell without a spawnable npm",
    exitCode: 1,
    stderr: "npm is missing from the non-interactive SSH PATH\n",
    shellEcho: "%OS% :OS\n",
    nodePlatform: "win32",
    windows: true,
  },
  {
    name: "a Linux host without npm",
    exitCode: 1,
    stderr: "npm is missing from the non-interactive SSH PATH\n",
    shellEcho: "%OS% :OS\n",
    nodePlatform: "linux",
    windows: false,
  },
  {
    name: "a POSIX host without Node",
    exitCode: 1,
    stderr: "Node is missing from the non-interactive SSH PATH\n",
    shellEcho: "%OS% :OS\n",
    nodePlatform: null,
    windows: false,
  },
  {
    name: "an unrecognized SSH failure",
    exitCode: 255,
    stderr: "Connection refused\n",
    shellEcho: "Windows_NT\n",
    nodePlatform: "win32",
    windows: false,
  },
  {
    name: "a ProxyCommand permission error",
    exitCode: 255,
    stderr: "bash: /usr/local/bin/proxy: Permission denied\n",
    shellEcho: "",
    nodePlatform: null,
    windows: false,
  },
  {
    name: "an untrusted host key",
    exitCode: 255,
    stderr: "Host key verification failed.\r\n",
    shellEcho: "Windows_NT\n",
    nodePlatform: "win32",
    windows: false,
    connect: { reason: "host_key_unknown", detail: "Host key verification failed." },
  },
  {
    name: "a changed host key",
    exitCode: 255,
    stderr:
      "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\n@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\nIT IS POSSIBLE THAT SOMEONE IS DOING SOMETHING NASTY!\nHost key verification failed.\n",
    shellEcho: "",
    nodePlatform: null,
    windows: false,
    connect: {
      reason: "host_key_changed",
      detail: "@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @",
    },
  },
  {
    name: "a rejected login",
    exitCode: 255,
    stderr: "me@test.example: Permission denied (publickey).\n",
    shellEcho: "",
    nodePlatform: null,
    windows: false,
    connect: { reason: "auth", detail: "me@test.example: Permission denied (publickey)." },
  },
  {
    name: "an unresolvable host name",
    exitCode: 255,
    stderr: "ssh: Could not resolve hostname test.example: Name or service not known\n",
    shellEcho: "",
    nodePlatform: null,
    windows: false,
    connect: {
      reason: "resolve",
      detail: "ssh: Could not resolve hostname test.example: Name or service not known",
    },
  },
  {
    name: "a refused connection",
    exitCode: 255,
    stderr: "ssh: connect to host test.example port 22: Connection refused\n",
    shellEcho: "",
    nodePlatform: null,
    windows: false,
    connect: {
      reason: "connect",
      detail: "ssh: connect to host test.example port 22: Connection refused",
    },
  },
])(
  "probe failure on $name keeps the SSH cause",
  ({ exitCode, stderr, shellEcho, nodePlatform, windows, connect }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const shellChecks: string[] = [];
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (command._tag !== "StandardCommand" || !["ssh", "tar"].includes(command.command)) return yield* Effect.die("Unexpected command");
          const remote = command.args.slice(command.args.indexOf("test.example") + 1).join(" ");
          const shellCheck = remote === "echo %OS% $env:OS";
          const platformCheck = remote === "node -p process.platform";
          if (shellCheck || platformCheck) shellChecks.push(remote);
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(123),
            stdout: Stream.make(
              new TextEncoder().encode(
                shellCheck ? shellEcho : platformCheck ? `${nodePlatform ?? ""}\n` : "",
              ),
            ),
            stderr: Stream.make(
              new TextEncoder().encode(shellCheck || platformCheck ? "" : stderr),
            ),
            all: Stream.empty,
            exitCode: Effect.succeed(
              ChildProcessSpawner.ExitCode(
                shellCheck ? 0 : platformCheck ? (nodePlatform === null ? 1 : 0) : exitCode,
              ),
            ),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            stdin: Sink.drain,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void),
          });
        }),
      );
      const failure = yield* SshDeviceHost.probe({
        kind: "ssh",
        id: "test",
        label: "Test",
        target: "test.example",
      }).pipe(
        Effect.provide(layerTest(home)),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.flip,
      );
      expect(failure).toMatchObject({ _tag: "DeviceHostError", step: "probe" });
      const sshFailure = { _tag: "SshCommandError", exitCode, stderr };
      expect(failure.cause).toMatchObject(
        windows
          ? { _tag: "SshWindowsHostError", cause: sshFailure }
          : connect
            ? { _tag: "SshConnectError", ...connect, target: "test.example", cause: sshFailure }
            : sshFailure,
      );
      // A transport failure has no remote shell to ask.
      if (exitCode === 255) expect(shellChecks).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(agentInstallation), Effect.provide(deviceRuntime)),
);

const lifecycleHost = Effect.fnUntraced(function* (
  onStatus?: Parameters<typeof SshDeviceHost.make>[2],
) {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped();
  const entry = `${home}/bin/agent-device.mjs`;
  yield* fs.makeDirectory(`${home}/bin`);
  yield* fs.writeFileString(entry, "");
  yield* fs.writeFileString(`${home}/package.json`, '{"version":"9.0.0"}');
  const modes: string[] = [];
  const forwards: Deferred.Deferred<void>[] = [];
  let liveForwards = 0;
  let failStarts = false;
  let daemonAvailable = true;
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (command._tag !== "StandardCommand" || !["ssh", "tar"].includes(command.command)) return yield* Effect.die("Unexpected command");
      const forwarding = command.args.includes("-L");
      let ended: Deferred.Deferred<void> | undefined;
      let mode = "";
      if (forwarding) {
        ended = yield* Deferred.make<void>();
        forwards.push(ended);
        liveForwards++;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            liveForwards--;
          }),
        );
      } else if (command.command !== "tar") {
        const input = command.options.stdin;
        if (
          !input ||
          typeof input !== "object" ||
          !("stream" in input) ||
          !Stream.isStream(input.stream)
        )
          return yield* Effect.die("Missing script");
        const script = yield* input.stream.pipe(
          Stream.decodeText(),
          Stream.runFold(
            () => "",
            (a, b) => a + b,
          ),
        );
        mode = /const mode = "([^"]+)"/.exec(`${command.args.at(-1)}\n${script}`)?.[1] ?? "unknown";
        modes.push(mode);
      }
      const output = forwarding
        ? FORWARDS_HELD
        : command.command === "tar"
          ? "archive"
          : JSON.stringify({
              nodePath: "/node",
              platforms: [],
              tools: {
                hub: {
                  requiredVersion: "1.0.0",
                  installedVersions: ["1.0.0"],
                  runningVersion: "1.0.0",
                },
                agent: { requiredVersion: "9.0.0", installedVersions: [], runningVersion: null },
              },
              hubPort: 1234,
              hubToken: "hub-token",
              helpers: { serveSimAxSettings: null, serveSimCli: null },
              ...(mode === "agent-start" && daemonAvailable
                ? { daemonPort: 1235, token: "fixture", entryPath: "/agent.mjs" }
                : {}),
            });
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(123),
        stdout: Stream.make(new TextEncoder().encode(output)),
        stderr: Stream.empty,
        all: Stream.empty,
        exitCode: ended
          ? Deferred.await(ended).pipe(Effect.as(ChildProcessSpawner.ExitCode(255)))
          : Effect.succeed(ChildProcessSpawner.ExitCode(mode === "start" && failStarts ? 1 : 0)),
        isRunning: Effect.succeed(forwarding),
        kill: () => Effect.void,
        stdin: Sink.drain,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    }),
  );
  const host = yield* SshDeviceHost.make(
    { kind: "ssh", id: "test", label: "Test", target: "test.example" },
    undefined,
    onStatus,
  ).pipe(
    Effect.provide(Layer.mergeAll(layerTest(home), simulatedNetwork)),
    Effect.provideService(ProcessRunner.ProcessRunner, miseRunner(entry)),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, new Response("ok"))),
      ),
    ),
  );
  return {
    host,
    modes,
    forwards,
    liveForwards: () => liveForwards,
    failStarts: (fail: boolean) => {
      failStarts = fail;
    },
    omitDaemon: () => {
      daemonAvailable = false;
    },
  };
});

it.effect.each([false, true])(
  "lifecycle: stop invalidates a pending agent upgrade (restart=%s)",
  (restart) =>
    Effect.gen(function* () {
      const { host, modes, liveForwards } = yield* lifecycleHost();
      const phases: string[] = [];
      yield* host.ensureReady((phase) =>
        Effect.sync(() => {
          phases.push(phase);
        }),
      );
      expect(phases).toEqual(["starting"]);
      const upgrading = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const upgrade = yield* host
        .ensureAgentReady(() =>
          Deferred.succeed(upgrading, undefined).pipe(Effect.andThen(Deferred.await(resume))),
        )
        .pipe(Effect.result, Effect.forkChild);
      yield* Deferred.await(upgrading);
      yield* host.stop;
      if (restart) yield* host.ensureReady(() => Effect.void);
      yield* Deferred.succeed(resume, undefined);
      const result = yield* Fiber.join(upgrade);
      expect(result).toMatchObject({ _tag: "Failure", failure: { step: "starting agent tools" } });
      expect(modes).toEqual(
        restart ? ["probe", "start", "stop", "probe", "start"] : ["probe", "start", "stop"],
      );
      expect(liveForwards()).toBe(restart ? 1 : 0);
      expect(Boolean(yield* host.current)).toBe(restart);
      yield* host.stopAgent;
      if (restart)
        expect((yield* host.ensureAgentReady(() => Effect.void)).agentDevice.token).toBe("fixture");
      yield* host.stop;
      expect(liveForwards()).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(deviceRuntime)),
);

it.effect("lifecycle: a reconnect waiting in backoff cannot start a later run", () =>
  Effect.gen(function* () {
    const reconnecting = yield* Deferred.make<void>();
    const { host, modes, forwards, failStarts } = yield* lifecycleHost((_status, detail) =>
      detail === "Reconnecting to device host…"
        ? Deferred.succeed(reconnecting, undefined).pipe(Effect.asVoid)
        : Effect.void,
    );
    yield* host.ensureReady(() => Effect.void);
    yield* Deferred.succeed(forwards[0]!, undefined);
    yield* Deferred.await(reconnecting);
    yield* Effect.yieldNow;
    yield* host.stop;
    failStarts(true);
    expect((yield* host.ensureReady(() => Effect.void).pipe(Effect.result))._tag).toBe("Failure");
    failStarts(false);
    yield* TestClock.adjust("2 seconds");
    expect(modes).toEqual(["probe", "start", "stop", "probe", "start"]);
    expect(yield* host.current).toBeNull();
    yield* host.ensureReady(() => Effect.void);
    expect(forwards).toHaveLength(2);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(deviceRuntime, TestClock.layer())),
  ),
);

it.effect("lifecycle: stopping interrupts a blocked reconnect notification", () =>
  Effect.gen(function* () {
    const reporting = yield* Deferred.make<void>();
    let interrupted = false;
    const { host, modes, forwards, liveForwards } = yield* lifecycleHost((_status, detail) =>
      detail === "Reconnecting to device host…"
        ? Deferred.succeed(reporting, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                interrupted = true;
              }),
            ),
          )
        : Effect.void,
    );
    yield* host.ensureReady(() => Effect.void);
    yield* Deferred.succeed(forwards[0]!, undefined);
    yield* Deferred.await(reporting);
    yield* host.stop;
    expect(interrupted).toBe(true);
    expect(liveForwards()).toBe(0);
    expect(modes).toEqual(["probe", "start", "stop"]);
  }).pipe(Effect.scoped, Effect.provide(deviceRuntime)),
);

it.effect("lifecycle: the retry backs off after a failed start and can recover", () =>
  Effect.gen(function* () {
    const statuses: string[] = [];
    const { host, modes, forwards, failStarts, liveForwards } = yield* lifecycleHost((status) =>
      Effect.sync(() => {
        statuses.push(status);
      }),
    );
    yield* host.ensureReady(() => Effect.void);
    yield* Deferred.succeed(forwards[0]!, undefined);
    failStarts(true);
    yield* TestClock.adjust("1 second");
    expect(statuses).toEqual(["starting", "ready", "starting", "failed"]);
    expect(modes).toEqual(["probe", "start", "start"]);
    expect(liveForwards()).toBe(0);
    failStarts(false);
    yield* TestClock.adjust("1999 millis");
    expect(modes).toHaveLength(3);
    yield* TestClock.adjust("1 millis");
    expect(modes).toEqual(["probe", "start", "start", "start"]);
    expect(statuses.slice(-2)).toEqual(["starting", "ready"]);
    expect(liveForwards()).toBe(1);
    expect(yield* host.current).not.toBeNull();
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(deviceRuntime, TestClock.layer())),
  ),
);

it.effect(
  "lifecycle: an explicit repair replaces the retry even if the new forward also drops",
  () =>
    Effect.gen(function* () {
      const { host, modes, forwards } = yield* lifecycleHost();
      yield* host.ensureReady(() => Effect.void);
      yield* Deferred.succeed(forwards[0]!, undefined);
      yield* TestClock.adjust("500 millis");
      expect(yield* host.current).toBeNull();
      yield* host.ensureReady(() => Effect.void);
      yield* Deferred.succeed(forwards[1]!, undefined);
      yield* TestClock.adjust("500 millis");
      expect(modes).toEqual(["probe", "start", "probe", "start"]);
      expect(yield* host.current).toBeNull();
      yield* TestClock.adjust("500 millis");
      expect(modes).toEqual(["probe", "start", "probe", "start", "start"]);
      expect(forwards).toHaveLength(3);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(deviceRuntime, TestClock.layer())),
    ),
);

it.effect("lifecycle: an upgrade can recover a dropped forward from the same run", () =>
  Effect.gen(function* () {
    const reconnecting = yield* Deferred.make<void>();
    const { host, modes, forwards, failStarts, liveForwards } = yield* lifecycleHost(
      (_status, detail) =>
        detail === "Reconnecting to device host…"
          ? Deferred.succeed(reconnecting, undefined).pipe(Effect.asVoid)
          : Effect.void,
    );
    yield* host.ensureReady(() => Effect.void);
    const agent = yield* host.ensureAgentReady(() =>
      Deferred.succeed(forwards[0]!, undefined).pipe(Effect.andThen(Deferred.await(reconnecting))),
    );
    expect(agent.agentDevice.token).toBe("fixture");
    expect(modes).toEqual(["probe", "start", "agent-start"]);
    expect(liveForwards()).toBe(1);
    failStarts(true);
    yield* host.stopAgent;
    expect(modes).toEqual(["probe", "start", "agent-start", "stop-agent", "start"]);
    expect(yield* host.current).toBeNull();
    expect(liveForwards()).toBe(0);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(deviceRuntime, TestClock.layer())),
  ),
);

it.effect("lifecycle: upgrading fails if the remote start did not publish an agent endpoint", () =>
  Effect.gen(function* () {
    const { host, modes, omitDaemon } = yield* lifecycleHost();
    omitDaemon();
    const error = yield* host.ensureAgentReady(() => Effect.void).pipe(Effect.flip);
    expect(error).toMatchObject({
      step: "starting agent tools",
      cause: { message: "Daemon endpoint missing" },
    });
    expect(modes).toEqual(["probe", "start", "agent-start"]);
    expect(yield* host.current).not.toBeNull();
  }).pipe(Effect.scoped, Effect.provide(deviceRuntime)),
);

it.effect("lifecycle: an explicit repair cancels a retry already waiting for the host lock", () =>
  Effect.gen(function* () {
    const { host, modes, forwards } = yield* lifecycleHost();
    yield* host.ensureReady(() => Effect.void);
    yield* Deferred.succeed(forwards[0]!, undefined);
    yield* TestClock.adjust("500 millis");
    const holding = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const repair = yield* host
      .ensureReady(() =>
        Deferred.succeed(holding, undefined).pipe(Effect.andThen(Deferred.await(resume))),
      )
      .pipe(Effect.forkChild);
    yield* Deferred.await(holding);
    yield* TestClock.adjust("500 millis");
    yield* Deferred.succeed(resume, undefined);
    yield* Fiber.join(repair);
    yield* TestClock.adjust("1 second");
    expect(modes).toEqual(["probe", "start", "probe", "start"]);
    expect(forwards).toHaveLength(2);
    expect(yield* host.current).not.toBeNull();
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(deviceRuntime, TestClock.layer())),
  ),
);

it.effect.each(["starting", "failed"] as const)(
  "lifecycle: a %s reconnect notification can stop its own run",
  (phase) =>
  Effect.gen(function* () {
    const stopped = yield* Deferred.make<void>();
    let stop = Effect.void;
    const { host, modes, forwards, failStarts } = yield* lifecycleHost((status, detail) =>
      (phase === "failed" ? status === "failed" : detail === "Reconnecting to device host…")
        ? stop.pipe(Effect.andThen(Deferred.succeed(stopped, undefined)), Effect.asVoid)
        : Effect.void,
    );
    stop = host.stop;
    yield* host.ensureReady(() => Effect.void);
    failStarts(phase === "failed");
    yield* Deferred.succeed(forwards[0]!, undefined);
    if (phase === "failed") yield* TestClock.adjust("1 second");
    yield* Deferred.await(stopped);
    yield* TestClock.adjust("2 seconds");
    expect(modes).toEqual(
      phase === "failed" ? ["probe", "start", "start", "stop"] : ["probe", "start", "stop"],
    );
    expect(yield* host.current).toBeNull();
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(deviceRuntime, TestClock.layer())),
  ),
);
