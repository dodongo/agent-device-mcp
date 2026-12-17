import { deviceDirectoryInfo } from "./DeviceEnvironment.test-support.ts";
import { deviceRuntime } from "./internal/HostProcess.test-support.ts";
import * as HttpClient from "effect/http/HttpClient";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { HttpEffect, HttpServer } from "effect/http";
import * as Layer from "effect/Layer";
import { NetAddress } from "effect/net";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { inlineSecrets, main, serve } from "./deviceMcp.ts";
import { DeviceSecrets } from "./DeviceSecrets.ts";
import { DeviceOwnership } from "./DeviceServer.ts";
import { DeviceListener } from "./internal/deviceMcpTransport.ts";
import { SecretProviderId } from "./secretValue.ts";

const run = (args: string[], files = FileSystem.makeNoop({})) => {
  const messages: string[] = [];
  return serve({
    argv: ["node", "device-mcp", ...args],
    cwd: () => "/working",
    stderr: { write: (message) => messages.push(message) },
  }).pipe(
    Effect.provide(Path.layer),
    Effect.provideService(FileSystem.FileSystem, files),
    Effect.provide(
      Layer.mergeAll(deviceRuntime, Layer.succeed(HttpClient.HttpClient, HttpClient.make(() => Effect.die("Unscripted HTTP request")))),
    ),
    Effect.flip,
    Effect.map((error) => ({ error, messages })),
  );
};

it.effect.each(
  [
    [],
    ["serve"],
    ["serve", "--base-dir", "--unknown"],
    ["serve", "--base-dir", "/test", "extra"],
  ].map((args) => ({ args })),
)("serve: rejects bad arguments with usage (%j)", ({ args }) =>
  Effect.gen(function* () {
    const { error, messages } = yield* run(args);
    expect(error.message).toBe("Usage: device-mcp serve --base-dir <dir>");
    expect(messages).toEqual([]);
  }),
);

it("main: prints the failure and exits 1", async () => {
  const messages: string[] = [];
  const listeners: string[] = [];
  const code = await main({
    argv: ["node", "device-mcp"],
    cwd: () => "/working",
    stderr: { write: (message) => messages.push(message) },
    once: (signal) => listeners.push(`once ${signal}`),
    off: (signal) => listeners.push(`off ${signal}`),
  });
  expect(code).toBe(1);
  expect(messages).toEqual(["Usage: device-mcp serve --base-dir <dir>\n"]);
  expect(listeners).toEqual(["once SIGINT", "once SIGTERM", "off SIGINT", "off SIGTERM"]);
});

it.effect("serve: names the invalid configuration file at startup", () =>
  Effect.gen(function* () {
    const { error } = yield* run(
      ["serve", "--base-dir", "relative"],
      FileSystem.makeNoop({
        readFileString: () => Effect.succeed('{"enableDeviceSupport":"yes"}'),
      }),
    );
    expect(error.message).toContain("/working/relative/userdata/device/config.json");
  }),
);

it.effect("serve: merges configuration edits over defaults and retains the last valid values", () =>
  Effect.gen(function* () {
    const endpoint = yield* Deferred.make<string>();
    const app = yield* Deferred.make<(request: Request) => Promise<Response>>();
    const errors = yield* Queue.unbounded<string>();
    const edits = yield* Queue.unbounded<FileSystem.WatchEvent>();
    const configPath = "/working/relative/userdata/device/config.json";
    let config: string | undefined;
    let published = "";
    const files = FileSystem.makeNoop({
      makeDirectory: () => Effect.void,
      lstat: () => Effect.succeed(deviceDirectoryInfo),
      remove: () => Effect.void,
      exists: () => Effect.succeed(false),
      readFileString: (path) =>
        Effect.suspend(() =>
          path === configPath && config !== undefined
            ? Effect.succeed(config)
            : Effect.fail(
                PlatformError.systemError({
                  _tag: "NotFound",
                  module: "FileSystem",
                  method: "readFileString",
                  pathOrDescriptor: path,
                }),
              ),
        ),
      writeFileString: (_path, value) =>
        Effect.sync(() => {
          published = value;
        }),
      rename: () => Effect.suspend(() => Deferred.succeed(endpoint, published)),
      watch: () => Stream.fromQueue(edits),
    });
    const address = yield* Effect.fromResult(
      NetAddress.inetAddressV4(NetAddress.ipv4Loopback, 12345),
    );
    const server = Layer.succeed(
      HttpServer.HttpServer,
      HttpServer.make({
        address,
        serve: (effect, middleware) =>
          Deferred.succeed(app, HttpEffect.toWebHandler(effect, middleware)),
      }),
    );
    const fiber = yield* serve({
      argv: ["node", "device-mcp", "serve", "--base-dir", "relative"],
      cwd: () => "/working",
      stderr: { write: (message) => Queue.offerUnsafe(errors, message) },
    }).pipe(
      Effect.provideService(DeviceListener, server),
      Effect.provideService(DeviceOwnership, () => Effect.void),
      Effect.provideService(FileSystem.FileSystem, files),
      Effect.provide(
        Layer.mergeAll(deviceRuntime, Layer.succeed(HttpClient.HttpClient, HttpClient.make(() => Effect.die("Unscripted HTTP request")))),
      ),
      Effect.forkScoped,
    );
    const { token }: { token: string } = JSON.parse(yield* Deferred.await(endpoint));
    const request = yield* Deferred.await(app);
    const headers = new Headers({
      authorization: `Bearer ${token}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-workspace-root": "/working",
    });
    const rpc = (method: string, params: object) =>
      Effect.promise(() =>
        request(
          new Request("http://localhost/mcp", {
            method: "POST",
            headers,
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          }),
        ),
      );
    const init = yield* rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    headers.set("mcp-session-id", yield* Effect.fromNullishOr(init.headers.get("mcp-session-id")));
    const screenshot = rpc("tools/call", { name: "device_screenshot", arguments: {} }).pipe(
      Effect.flatMap((response) => Effect.promise(() => response.text())),
    );
    expect(yield* screenshot).toContain("No device is open in this thread");
    config =
      '{"enableAgentDeviceAccess":false,"easDeviceHosts":[{"kind":"eas","id":"cloud","label":"Cloud"}]}';
    expect(yield* screenshot).toContain(
      "Set enableDeviceSupport and enableAgentDeviceAccess to true",
    );
    config = '{"enableAgentDeviceAccess":true}';
    expect(yield* screenshot).toContain("No device is open in this thread");
    config = '{"enableDeviceSupport":"invalid"}';
    yield* Queue.offer(edits, { _tag: "Update", path: configPath });
    expect(yield* Queue.take(errors)).toContain(configPath);
    expect(yield* screenshot).toContain("No device is open in this thread");
    yield* Fiber.interrupt(fiber);
  }).pipe(Effect.scoped),
);

it.effect("inlineSecrets: resolves inline values and names unsupported providers", () =>
  Effect.gen(function* () {
    const resolver = yield* DeviceSecrets;
    expect(yield* resolver.require("inline value")).toBe("inline value");
    const error = yield* Effect.flip(
      resolver.require({
        provider: SecretProviderId.make("example-provider"),
        reference: "test/reference",
      }),
    );
    expect(error.message).toBe(
      "Cannot resolve provider example-provider: device-mcp resolves only inline values.",
    );
  }).pipe(Effect.provide(inlineSecrets)),
);
