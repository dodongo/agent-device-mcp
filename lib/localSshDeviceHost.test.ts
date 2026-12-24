import * as TestClock from "effect/testing/TestClock";
import * as Fiber from "effect/Fiber";
import { deviceRuntime } from "./internal/HostProcess.test-support.ts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { mockSshResolution, resolutionContract } from "./localSshDeviceHost.test-support.ts";
import { isLocalSshDeviceHost, remoteSshDeviceHosts } from "./localSshDeviceHost.ts";

const host = (target: string, port?: number) => ({
  kind: "ssh" as const,
  id: target,
  label: target,
  target,
  ...(port ? { port } : {}),
});
const config = {
  local: ["192.0.2.42", "fd7a:115c:a1e0::1"],
  aliases: {
    "mac-mini": { hostname: "192.0.2.42" },
    remote: { hostname: "192.0.2.1" },
    loopback: { hostname: "127.0.1.1" },
    ipv6: { hostname: "::1" },
    "ipv6-expanded": { hostname: "0:0:0:0:0:0:0:1" },
    "ipv6-upper-local": { hostname: "FD7A:115C:A1E0::1" },
    "ipv6-remote": { hostname: "2001:DB8::1" },
    mapped: { hostname: "::ffff:127.0.0.1" },
    forwarded: { hostname: "127.0.0.1", port: 2222 },
    proxy: { hostname: "127.0.0.1", proxy: ["proxyjump", "bastion"] },
    command: { hostname: "127.0.0.1", proxy: ["proxycommand", "nc remote 22"] },
    unresolved: { hostname: "example.invalid" },
  },
  dns: {
    "example.invalid": "ENOTFOUND",
    named: ["127.0.0.1", "192.0.2.42"],
    mixed: ["127.0.0.1", "192.0.2.1"],
  },
} as const;
const provide = <A, E>(
  effect: Effect.Effect<A, E, Effect.Services<ReturnType<typeof isLocalSshDeviceHost>>>,
) => effect.pipe(Effect.provide(mockSshResolution(config)), Effect.provide(deviceRuntime));

it.effect("skips SSH aliases resolving to this machine, including loopback", () =>
  provide(
    Effect.gen(function* () {
      for (const target of [
        "mac-mini",
        "loopback",
        "ipv6",
        "ipv6-expanded",
        "ipv6-upper-local",
        "mapped",
        "named",
      ]) {
        expect(yield* isLocalSshDeviceHost(host(target))).toBe(true);
      }
    }),
  ),
);

it.effect("keeps remote, forwarded, proxied, and unresolved destinations", () =>
  provide(
    Effect.gen(function* () {
      for (const target of [
        "remote",
        "ipv6-remote",
        "forwarded",
        "proxy",
        "command",
        "unresolved",
        "mixed",
      ]) {
        expect(yield* isLocalSshDeviceHost(host(target))).toBe(false);
      }
    }),
  ),
);

it.effect("removes only self targets from a fanned-out host list", () =>
  provide(
    Effect.gen(function* () {
      const eas = {
        kind: "eas" as const,
        id: "eas",
        label: "Expo Simulators",
        accessToken: "",
        maxSessionMinutes: 30,
        idleMinutes: 10,
        maxConcurrentSessions: 2,
      };
      expect(
        yield* remoteSshDeviceHosts([host("mac-mini"), eas, host("remote"), host("forwarded")]),
      ).toEqual([eas, host("remote"), host("forwarded")]);
    }),
  ),
);

it.effect("isLocalSshDeviceHost: honors explicit port overrides on local aliases", () =>
  provide(
    Effect.gen(function* () {
      expect(yield* isLocalSshDeviceHost(host("mac-mini", 2222))).toBe(false);
      expect(yield* isLocalSshDeviceHost(host("forwarded", 22))).toBe(true);
    }),
  ),
);

it.effect("isLocalSshDeviceHost: matches isolated ssh configuration and localhost resolution", () =>
  resolutionContract.pipe(Effect.provide(mockSshResolution()), Effect.provide(deviceRuntime)),
);

it.effect("isLocalSshDeviceHost: rejects impossible address and port overrides", () =>
  Effect.gen(function* () {
    for (const invalid of [
      { local: ["not an IP"] },
      { aliases: { foo: { hostname: "test", port: 0 } } },
    ]) {
      expect(
        (yield* Effect.exit(Effect.provide(Effect.void, mockSshResolution(invalid))))._tag,
      ).toBe("Failure");
    }
  }),
);

it.effect("isLocalSshDeviceHost: times out slow DNS but fails unscripted lookups", () =>
  Effect.gen(function* () {
    const lookup = yield* isLocalSshDeviceHost(host("slow")).pipe(Effect.forkChild);
    yield* TestClock.adjust("1999 millis");
    expect(lookup.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust("1 millis");
    expect(yield* Fiber.join(lookup)).toBe(false);
    expect((yield* Effect.exit(isLocalSshDeviceHost(host("missing"))))._tag).toBe("Failure");
  }).pipe(
    Effect.provide(mockSshResolution({ dns: { slow: "timeout" } })),
    Effect.provide(deviceRuntime),
  ),
);

it.effect("rechecks interfaces when an address comes and goes", () => {
  const addresses = ["127.0.0.1"];
  return Effect.gen(function* () {
    const target = host("mac-mini");
    expect(yield* isLocalSshDeviceHost(target)).toBe(false);
    addresses.push("192.0.2.42");
    expect(yield* isLocalSshDeviceHost(target)).toBe(true);
    addresses.pop();
    expect(yield* remoteSshDeviceHosts([target])).toEqual([target]);
  }).pipe(Effect.provide(mockSshResolution({ ...config, local: addresses })), Effect.provide(deviceRuntime));
});
