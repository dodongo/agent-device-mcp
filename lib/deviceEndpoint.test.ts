import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { DeviceEndpointClient, deviceEndpointPath, readDeviceEndpoint } from "./deviceEndpoint.ts";

const token = "device-token".repeat(3);
const endpoint = { pid: 42, port: 12345, token, version: "test" };
const path = "/test/device/endpoint.json";

it.effect("deviceEndpointPath: places the endpoint under device state", () =>
  Effect.gen(function* () {
    expect(yield* deviceEndpointPath("/test")).toBe(path);
  }).pipe(Effect.provide(Path.layer)),
);

const probe = (data: object, status: number) =>
  readDeviceEndpoint(path).pipe(
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({
        readFileString: (name) => {
          expect(name).toBe(path);
          return Effect.succeed(JSON.stringify(data));
        },
      }),
    ),
    Effect.provideService(
      DeviceEndpointClient,
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          expect(request.method).toBe("GET");
          expect(request.url).toBe("http://127.0.0.1:12345/mcp");
          expect(request.headers.authorization).toBe(`Bearer ${token}`);
          return Effect.succeed(HttpClientResponse.fromWeb(request, new Response("", { status })));
        }),
      ),
    ),
  );

it.effect("readDeviceEndpoint: probes the loopback endpoint with the agent token", () =>
  Effect.gen(function* () {
    expect(yield* probe(endpoint, 200)).toEqual(endpoint);
  }),
);

it.effect("readDeviceEndpoint: rejects a shared agent and host token", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(probe({ ...endpoint, hostToken: token }, 200));
    expect(error._tag).toBe("SchemaError");
  }),
);

it.effect("readDeviceEndpoint: rejects a non-successful probe", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(probe(endpoint, 401));
    expect(error._tag).toBe("HttpClientError");
  }),
);
