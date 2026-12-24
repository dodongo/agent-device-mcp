import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Random from "effect/Random";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { HostnameLookup, LocalDeviceHostAddresses } from "../localSshDeviceHost.ts";
import * as HostProcess from "./HostProcess.ts";

export const nodePath = "/usr/local/bin/node";

interface HostOptions {
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly executable?: string;
  readonly standalone?: boolean;
  readonly pid?: number;
  readonly uid?: number;
  readonly running?: readonly number[];
  readonly draws?: readonly number[];
  readonly bytes?: readonly number[];
}

export const mockDeviceRuntime = ({
  platform = "darwin",
  home = "/Users/device",
  cwd = "/workspace",
  env = { HOME: home, PATH: "/usr/local/bin:/usr/bin:/bin" },
  executable = nodePath,
  standalone = false,
  pid = 42,
  uid = 501,
  running = [],
  draws,
  bytes,
}: HostOptions = {}) =>
  Layer.mergeAll(
    NodeFileSystem.layer,
    platform === "win32" ? NodePath.layerWin32 : NodePath.layerPosix,
    NodeCrypto.layerDigest,
    Layer.succeed(LocalDeviceHostAddresses, () => new Set(["127.0.0.1", "::1"])),
    Layer.succeed(HostnameLookup, (host) =>
      Effect.die(new Error(`Unscripted hostname lookup: ${host}`)),
    ),
    Layer.succeed(HostProcess.Platform, platform),
    Layer.succeed(HostProcess.HomeDirectory, home),
    Layer.succeed(HostProcess.WorkingDirectory, cwd),
    Layer.sync(HostProcess.Environment, () => ({ ...env })),
    Layer.succeed(HostProcess.ExecutablePath, executable),
    Layer.succeed(HostProcess.IsExecutable, standalone),
    Layer.succeed(HostProcess.UserId, platform === "win32" ? undefined : uid),
    Layer.succeed(HostProcess.ProcessId, pid),
    Layer.sync(HostProcess.Signal, () => {
      if (![pid, ...running].every((id) => Number.isSafeInteger(id) && id > 0 && id <= 0x7fffffff))
        throw new RangeError("Invalid pid");
      if (!Number.isInteger(uid) || uid < 0 || uid > 0xffffffff)
        throw new RangeError("Invalid uid");
      const processes = new Set([pid, ...running]);
      return (id, signal) => {
        if (signal !== 0) throw new Error(`Unexpected signal ${signal}`);
        if (!processes.has(id))
          throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH", syscall: "kill" });
        return true;
      };
    }),
    Layer.sync(Random.Random, () => {
      if (draws?.some((draw) => !(draw >= 0 && draw < 1)))
        throw new RangeError("Invalid random draw");
      let index = 0;
      const nextDoubleUnsafe = () => {
        const value = draws ? draws[index++] : (++index % 0x1000000) / 0x1000000;
        if (value === undefined) throw new Error("Unscripted random draw");
        return value;
      };
      return {
        nextDoubleUnsafe,
        nextIntUnsafe: () => Math.floor(nextDoubleUnsafe() * 2 ** 54) + Number.MIN_SAFE_INTEGER,
      };
    }),
    Layer.sync(SecureRandom.SecureRandom, () => {
      if (bytes?.some((byte) => !Number.isInteger(byte) || byte < 0 || byte > 255))
        throw new RangeError("Invalid random byte");
      let index = 0;
      return SecureRandom.make((size) => {
        if (bytes && index + size > bytes.length) throw new Error("Unscripted random byte");
        const result = bytes
          ? Uint8Array.from(bytes.slice(index, index + size))
          : Uint8Array.from({ length: size }, (_, offset) => 1 + Math.floor((index + offset) / 16));
        index += size;
        return result;
      });
    }),
    Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) =>
        Effect.die(new Error(`Unscripted ${command._tag} spawn`)),
      ),
    ),
  );

export const deviceRuntime = mockDeviceRuntime();
