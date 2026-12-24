import { isIP } from "node:net";
import { expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { HostnameLookup, LocalDeviceHostAddresses } from "./localSshDeviceHost.ts";
import { HostnameLookupError } from "./internal/HostProcess.ts";
import { runSshCommand } from "./internal/command.ts";

type Alias = {
  readonly hostname: string;
  readonly port?: number;
  readonly proxy?: readonly ["proxyjump" | "proxycommand", string];
};

interface Resolution {
  readonly aliases?: Readonly<Record<string, Alias>>;
  readonly local?: readonly string[];
  readonly dns?: Readonly<Record<string, readonly string[] | "ENOTFOUND" | "timeout">>;
}

export const mockSshResolution = ({
  aliases = {},
  local = ["127.0.0.1", "::1"],
  dns = { localhost: ["127.0.0.1"] },
}: Resolution = {}) =>
  Layer.mergeAll(
    Layer.sync(LocalDeviceHostAddresses, () => {
      for (const addresses of [local, ...Object.values(dns)]) {
        if (
          typeof addresses !== "string" &&
          (!addresses.length || addresses.some((ip) => !isIP(ip)))
        )
          throw new Error("Invalid IP addresses");
      }
      return () => new Set(local);
    }),
    Layer.succeed(HostnameLookup, (hostname) => {
      const value = Object.hasOwn(dns, hostname) ? dns[hostname] : undefined;
      if (!value) return Effect.die(new Error(`Unscripted hostname lookup: ${hostname}`));
      if (value === "timeout") return Effect.never;
      if (value === "ENOTFOUND")
        return Effect.fail(
          new HostnameLookupError({
            hostname,
            cause: Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: value }),
          }),
        );
      return Effect.succeed(value);
    }),
    Layer.sync(ChildProcessSpawner.ChildProcessSpawner, () => {
      let pid = 100;
      for (const alias of Object.values(aliases)) {
        if (
          !/^\S+$/.test(alias.hostname) ||
          (alias.port !== undefined &&
            (!Number.isInteger(alias.port) || alias.port < 1 || alias.port > 65535)) ||
          (alias.proxy && /[\r\n]/.test(alias.proxy[1]))
        )
          throw new Error("Invalid SSH alias");
      }
      return ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          if (command._tag !== "StandardCommand" || !["ssh", "ssh.exe"].includes(command.command))
            throw new Error("Expected ssh");
          const args = command.args.map(String);
          const target = args.at(-1);
          if (!target || !args.includes("-G") || args.at(-2) !== "--")
            throw new Error("Expected ssh -G -- target");
          const alias =
            Object.hasOwn(aliases, target) && !args.includes("-F") ? aliases[target] : undefined;
          const port = args.includes("-p")
            ? Number(args[args.indexOf("-p") + 1])
            : (alias?.port ?? 22);
          if (!Number.isInteger(port) || port < 1 || port > 65535)
            throw new Error("Invalid SSH port");
          const output = `hostname ${alias?.hostname ?? target}\nport ${port}\n${alias?.proxy ? `${alias.proxy.join(" ")}\n` : ""}`;
          const stdout = Stream.make(new TextEncoder().encode(output));
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(++pid),
            stdout,
            stderr: Stream.empty,
            all: stdout,
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            stdin: Sink.drain,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void),
          });
        }),
      );
    }),
  );

export const resolutionContract = Effect.gen(function* () {
  const addresses = yield* (yield* HostnameLookup)("localhost");
  expect(addresses.some((ip) => ip === "127.0.0.1" || ip === "::1")).toBe(true);
  for (const port of [null, 2222]) {
    const { stdout } = yield* runSshCommand(
      { alias: "127.0.0.1", hostname: "127.0.0.1", username: null, port },
      { preHostArgs: ["-G", "-F", "/dev/null"] },
    );
    expect(stdout.split("\n")).toContain("hostname 127.0.0.1");
    expect(stdout.split("\n")).toContain(`port ${port ?? 22}`);
  }
});
