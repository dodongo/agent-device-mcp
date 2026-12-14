import { isIP } from "node:net";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect } from "@effect/vitest";
import { normalizeHostname } from "./hostClassification.ts";
import { makeWithProbes, NetError, NetListenError, NetService } from "./Net.ts";

interface Endpoint {
  readonly host: string;
  readonly port: number;
}

interface Network {
  readonly ephemeral?: readonly [number, number];
  readonly listeners?: readonly Endpoint[];
  readonly failures?: readonly (Endpoint & {
    readonly code: "EACCES" | "EADDRINUSE" | "EADDRNOTAVAIL" | "EAFNOSUPPORT";
  })[];
}

const address = (host: string) => {
  const name = normalizeHostname(host);
  if (!name) return "::";
  if (name === "localhost") return "127.0.0.1";
  if (!isIP(name)) throw new Error(`Unconfigured network host: ${host}`);
  return name;
};

const covers = (bound: string, host: string) =>
  bound === host || bound === "::" || (bound === "0.0.0.0" && isIP(host) === 4);

const portNumber = (port: number, min = 1) => {
  if (!Number.isInteger(port) || port < min || port > 65535)
    throw new RangeError(`Invalid port: ${port}`);
  return port;
};

export const mockNetwork = ({
  ephemeral = [41000, 65535],
  listeners = [],
  failures = [],
}: Network = {}) =>
  Layer.sync(NetService, () => {
    const first = portNumber(ephemeral[0]);
    const last = portNumber(ephemeral[1], first);
    let next = first;
    const bound: Endpoint[] = [];
    const busy = (port: number, host: string) =>
      bound.some(
        (endpoint) =>
          endpoint.port === port && (covers(endpoint.host, host) || covers(host, endpoint.host)),
      );
    for (const endpoint of listeners) {
      const host = address(endpoint.host);
      const port = portNumber(endpoint.port);
      if (busy(port, host)) throw new Error(`Conflicting listener: ${host}:${port}`);
      bound.push({ host, port });
    }
    const errors = new Map<string, NonNullable<Network["failures"]>[number]["code"]>();
    for (const failure of failures) {
      const host = address(failure.host);
      const port = portNumber(failure.port);
      const key = `${host}:${port}`;
      if (busy(port, host) || errors.has(key)) throw new Error(`Conflicting bind failure: ${key}`);
      errors.set(key, failure.code);
    }
    const bind = (port: number, host: string) =>
      busy(port, host) ? "EADDRINUSE" : errors.get(`${host}:${port}`);
    const reserveLoopbackPort = (host = "127.0.0.1") =>
      Effect.suspend(() => {
        const name = address(host);
        for (let i = first; i <= last; i++) {
          const port = next;
          next = next === last ? first : next + 1;
          if (!bind(port, name)) return Effect.succeed(port);
        }
        return Effect.fail(new NetError({ message: "Failed to reserve loopback port" }));
      });
    return makeWithProbes({
      reserveLoopbackPort,
      hasListenerOnHost: (port, host) =>
        Effect.sync(() => {
          const name = address(host);
          portNumber(port, 0);
          return bound.some((endpoint) => endpoint.port === port && covers(endpoint.host, name));
        }),
      probeListenOnHost: (port, host) =>
        Effect.suspend(() => {
          const name = address(host);
          portNumber(port, 0);
          if (port === 0)
            return reserveLoopbackPort(name).pipe(
              Effect.match({ onSuccess: () => true, onFailure: () => false }),
            );
          const code = bind(port, name);
          if (code === "EADDRINUSE") return Effect.succeed(false);
          if (!code || code === "EAFNOSUPPORT" || code === "EADDRNOTAVAIL")
            return Effect.succeed(true);
          const cause = Object.assign(new Error(`listen ${code}: ${host}:${port}`), { code });
          return Effect.fail(new NetListenError({ host, port, code, cause }));
        }),
    });
  });

export const networkContract = (occupied: number) =>
  Effect.gen(function* () {
    const net = yield* NetService;
    const host = "127.0.0.1";
    expect(yield* net.hasListenerOnHost(occupied, host)).toBe(true);
    expect(yield* net.probeListenOnHost(occupied, host)).toBe(false);
    expect(yield* net.canListenOnHost(occupied, host)).toBe(false);
    expect(yield* net.isPortAvailableOnLoopback(occupied)).toBe(false);
    const free = yield* net.findAvailablePort(occupied);
    expect(free).not.toBe(occupied);
    expect(free).toBeGreaterThan(0);
    expect(free).toBeLessThanOrEqual(65535);
    expect(yield* net.hasListenerOnHost(free, host)).toBe(false);
    expect(yield* net.probeListenOnHost(free, host)).toBe(true);
    expect(yield* net.canListenOnHost(free, host)).toBe(true);
    expect(yield* net.findAvailablePort(free)).toBe(free);
  });
