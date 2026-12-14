import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export const DeviceEndpointClient = Context.Reference("@dotfiles/device/DeviceEndpointClient", {
  defaultValue: () => NodeHttpClient.layerNodeHttp,
});

const token = Schema.String.check(Schema.isMinLength(32));
const endpointSchema = Schema.Struct({
  pid: Schema.Int.check(Schema.isGreaterThan(0)),
  port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
  token,
  hostToken: Schema.optionalKey(token),
  version: Schema.String,
}).check(Schema.makeFilter((endpoint) => endpoint.hostToken !== endpoint.token));

                                                        

export const deviceEndpointPath = (stateDir        ) =>
  Effect.map(Path.Path, (path) => path.join(stateDir, "device", "endpoint.json"));

export const readDeviceEndpoint = Effect.fn("readDeviceEndpoint")(function* (path        ) {
  const fs = yield* FileSystem.FileSystem;
  const endpoint = yield* Schema.decodeEffect(Schema.fromJsonString(endpointSchema))(
    yield* fs.readFileString(path),
  );
  const clientLayer = yield* DeviceEndpointClient;
  yield* HttpClientRequest.get(`http://127.0.0.1:${endpoint.port}/mcp`, {
    headers: { authorization: `Bearer ${endpoint.token}` },
  }).pipe(
    (request) =>
      Effect.flatMap(HttpClient.HttpClient, (client) =>
        HttpClient.filterStatusOk(client).execute(request),
      ),
    Effect.flatMap((response) => response.arrayBuffer),
    Effect.timeout("500 millis"),
    Effect.provide(clientLayer),
  );
  return endpoint;
});
