import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { simulatedNetwork } from "../DeviceEnvironment.test-support.ts";
import { mockNetwork, networkContract } from "./Net.test-support.ts";
import { NetService } from "./Net.ts";

it.effect("NetService: releases temporary reservations and reuses free preferred ports", () =>
  Effect.gen(function* () {
    const net = yield* NetService;
    const port = yield* net.reserveLoopbackPort();
    expect(yield* net.canListenOnHost(port, "127.0.0.1")).toBe(true);
    expect(yield* net.findAvailablePort(port)).toBe(port);
  }).pipe(Effect.provide(simulatedNetwork)),
);

it.effect("NetService: matches an occupied loopback socket", () =>
  networkContract(41000).pipe(
    Effect.provide(mockNetwork({ listeners: [{ host: "127.0.0.1", port: 41000 }] })),
  ),
);

it.effect("NetService: separates bind failures from listeners and skips wildcard conflicts", () =>
  Effect.gen(function* () {
    const net = yield* NetService;
    const host = "127.0.0.1";
    expect(yield* net.hasListenerOnHost(42000, host)).toBe(false);
    expect(yield* net.canListenOnHost(42000, host)).toBe(false);
    expect(yield* Effect.flip(net.probeListenOnHost(42000, host))).toMatchObject({
      host,
      port: 42000,
      code: "EACCES",
    });
    expect(yield* net.probeListenOnHost(42000, "::1")).toBe(true);
    expect(yield* net.findAvailablePort(42000, "0.0.0.0")).toBe(42002);
    expect(yield* net.reserveLoopbackPort()).toBe(42001);
    expect(yield* net.reserveLoopbackPort()).toBe(42002);
    expect(yield* net.reserveLoopbackPort()).toBe(42001);
  }).pipe(
    Effect.provide(
      mockNetwork({
        ephemeral: [42000, 42002],
        listeners: [{ host: "::1", port: 42001 }],
        failures: [
          { host: "127.0.0.1", port: 42000, code: "EACCES" },
          { host: "::1", port: 42000, code: "EAFNOSUPPORT" },
        ],
      }),
    ),
  ),
);

it.effect("NetService: reports exhaustion when every ephemeral port is bound", () =>
  Effect.gen(function* () {
    const net = yield* NetService;
    expect(yield* net.hasListenerOnHost(43000, "127.0.0.1")).toBe(true);
    expect(yield* net.canListenOnHost(0, "127.0.0.1")).toBe(false);
    expect((yield* Effect.flip(net.reserveLoopbackPort()))._tag).toBe("NetError");
  }).pipe(
    Effect.provide(
      mockNetwork({ ephemeral: [43000, 43000], listeners: [{ host: "0.0.0.0", port: 43000 }] }),
    ),
  ),
);

it.effect.each([
  { ephemeral: [5, 1] },
  { ephemeral: [65535, 65536] },
  { listeners: [{ host: "localhost", port: 0 }] },
  {
    listeners: [
      { host: "::", port: 80 },
      { host: "localhost", port: 80 },
    ],
  },
  {
    listeners: [{ host: "localhost", port: 80 }],
    failures: [{ host: "localhost", port: 80, code: "EACCES" }],
  },
] as const)("NetService: rejects impossible configuration %j", (config) =>
  Effect.gen(function* () {
    const result = yield* Effect.exit(Effect.provide(NetService, mockNetwork(config)));
    expect(result._tag).toBe("Failure");
  }),
);
