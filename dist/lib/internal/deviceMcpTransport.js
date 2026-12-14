import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { AiError, McpSchema, Tool, Toolkit, McpServer, McpProtocol } from "effect/ai";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import {
  HttpEffect,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";

import { DeviceCaller } from "../DeviceCaller.js";
import { DeviceConfigureTool } from "../DeviceConfigureTool.js";
                                                                 
import * as DeviceService from "../DeviceService.js";
import { handlers as standaloneDeviceHandlers } from "../handlers.js";
import { DeviceToolError } from "../schemas.js";
import { DeviceToolkit } from "../tools.js";
                            
                                    
                                                      
const { device_list, device_open, device_close, device_screenshot } = DeviceToolkit.tools;
const standaloneStandardToolkit = Toolkit.make(device_list, device_open, device_close);
const standaloneScreenshotToolkit = Toolkit.make(device_screenshot);

                    
                                          

const isNullSchema = (value      ) =>
  Predicate.isObject(value) && value.type === "null" && Object.keys(value).length === 1;

const isBareAnyOf = (value      )                                  =>
  Predicate.isObject(value) && Array.isArray(value.anyOf) && Object.keys(value).length === 1;
const isJsonStringSchema = (value      ) =>
  Predicate.isObject(value) &&
  value.type === "string" &&
  value.contentMediaType === "application/json";

const SAFE_INTEGER_BOUNDS                         = {
  maximum: Number.MAX_SAFE_INTEGER,
  minimum: Number.MIN_SAFE_INTEGER,
};
const isNonStringEnum = (key        , value      ) =>
  key === "enum" && Array.isArray(value) && value.some((item) => typeof item !== "string");

const tagOf = (branch            , key        )       => {
  const property = Predicate.isObject(branch.properties) ? branch.properties[key] : undefined;
  return Predicate.isObject(property) && Array.isArray(property.enum) && property.enum.length === 1
    ? property.enum[0]
    : undefined;
};

const mergeBranchProperties = (
  objects                                                    ,
  tag        ,
  properties            ,
)       => {
  const entries = objects.flatMap((object) => Object.entries(object.properties));
  for (const [name, property] of entries) {
    if (name === tag) continue;
    const seen = properties[name];
    if (seen === undefined) {
      properties[name] = property;
      continue;
    }
    const serialized = JSON.stringify(property);
    if (JSON.stringify(seen) === serialized) continue;
    const options = isBareAnyOf(seen) ? seen.anyOf : [seen];
    if (options.every((option) => JSON.stringify(option) !== serialized)) {
      properties[name] = { anyOf: [...options, property] };
    }
  }
};

const mergeTaggedObjects = (branches                     )                         => {
  if (branches.length < 2) return undefined;
  const objects = branches.filter(
    (branch)                                                    =>
      Predicate.isObject(branch) &&
      branch.type === "object" &&
      Predicate.isObject(branch.properties),
  );
  if (objects.length !== branches.length) return undefined;
  const tag = Object.keys(objects[0] .properties).find((key) => {
    const values = objects.map((object) => tagOf(object, key));
    return values.every((value) => value !== undefined) && new Set(values).size === values.length;
  });
  if (tag === undefined) return undefined;
  const properties             = {
    [tag]: { type: "string", enum: objects.map((object) => tagOf(object, tag)) },
  };
  mergeBranchProperties(objects, tag, properties);
  const [first = [], ...others] = objects.map((object) =>
    Array.isArray(object.required) ? object.required : [],
  );
  const requiredByAll = first.filter(
    (name) => name !== tag && others.every((required) => required.includes(name)),
  );
  return { type: "object", properties, required: [tag, ...requiredByAll] };
};

const compactObject = (schema            )             => {
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const result             = {};
  const entries = Object.entries(schema).filter(
    ([key, value]) => key !== "additionalProperties" || value !== true,
  );
  for (const [key, value] of entries) {
    if (SAFE_INTEGER_BOUNDS[key] === value) continue;
    if (isNonStringEnum(key, value)) continue;
    result[key] =
      key === "properties" && Predicate.isObject(value)
        ? Object.fromEntries(
            Object.entries(value).map(([name, property]) => [
              name,
              compact(property, !required.has(name)),
            ]),
          )
        : compact(value, false);
  }
  return result;
};

const compactUnion = (result            , alternatives        , optional         )             => {
  const branches = alternatives
    .flatMap((branch) => (isBareAnyOf(branch) ? branch.anyOf : [branch]))
    .filter((branch) => !(optional && isNullSchema(branch)) && !isJsonStringSchema(branch));
  const { anyOf: _anyOf, ...rest } = result;
  const only = branches.length === 1 ? branches[0] : mergeTaggedObjects(branches);
  return Predicate.isObject(only) ? { ...only, ...rest } : { ...rest, anyOf: branches };
};

const compact = (schema      , optional         )       => {
  if (Array.isArray(schema)) return schema.map((item) => compact(item, false));
  if (!Predicate.isObject(schema)) return schema;
  const result = compactObject(schema);
  return Array.isArray(result.anyOf) ? compactUnion(result, result.anyOf, optional) : result;
};

const advertisedJsonSchema = (tool          ) =>
  compact(Tool.getJsonSchema(tool), false)                                         ;

const cutText = (text        , max        ) => {
  if (text.length <= max) return text;
  return `${text.slice(0, max).replace(/[\uD800-\uDBFF]$/, "")}…`;
};

const MAX_NAMED_ARGUMENTS = 5;
const MAX_ARGUMENT_NAME_CHARS = 64;

const advertisedArgumentsOnly = (tool          ) => {
  const { properties } = advertisedJsonSchema(tool);
  const accepted = new Set(Predicate.isObject(properties) ? Object.keys(properties) : []);
  const acceptedText = [...accepted].join(", ") || "none";
  return Schema.Record(Schema.String, Schema.Unknown).check(
    Schema.makeFilter((input) => {
      const unknown = Object.keys(input).filter((key) => !accepted.has(key));
      if (unknown.length === 0) return undefined;
      const named = unknown
        .slice(0, MAX_NAMED_ARGUMENTS)
        .map((key) => JSON.stringify(cutText(key, MAX_ARGUMENT_NAME_CHARS)));
      const more =
        unknown.length > named.length ? ` and ${unknown.length - named.length} more` : "";
      return `Unknown argument${unknown.length === 1 ? "" : "s"} ${named.join(", ")}${more}. Accepted arguments: ${acceptedText}.`;
    }),
  );
};

const decodeAsAdvertised =                                         (
  toolkit                        ,
)                         =>
  Toolkit.make(
    ...Object.values(toolkit.tools).map((tool) =>
      tool.setParameters(
        advertisedArgumentsOnly(tool).pipe(
          Schema.decodeTo(Schema.toCodecJson(tool.parametersSchema)),
        ),
      ),
    ),
  )                                     ;

const parameterValidationMessage = (error         ) =>
  AiError.isAiError(error) && error.reason._tag === "ToolParameterValidationError"
    ? error.reason.message
    : undefined;

const isDeviceToolError = Schema.is(DeviceToolError);

const deviceScreenshotFailureText = (error         ) => {
  if (!isDeviceToolError(error)) {
    return parameterValidationMessage(error) ?? "Device screenshot failed.";
  }
  return error._tag === "DeviceOperationError" && error.reason === "hub_rejected"
    ? `${error.message} Call device_list to check the device state, and device_open if it needs to be reopened.`
    : error.message;
};

                           
                        
                                   
                          
                           
                            
    
                                  
 

const decodeFailureTag = Schema.decodeUnknownOption(Schema.Struct({ _tag: Schema.String }));

const imageToolFailure =
     (toolName        , operation        , failureText                                 ) =>
  (cause                ) => {
    if (Cause.hasInterrupts(cause) || cause.reasons.some(Cause.isDieReason)) {
      return Effect.failCause(cause).pipe(Effect.orDie);
    }
    const failures = cause.reasons.filter(Cause.isFailReason);
    const firstFailure = failures[0]?.error;
    const errorTag = decodeFailureTag(firstFailure).pipe(
      Option.map(({ _tag }) => _tag),
      Option.getOrElse(() => `${toolName}Error`),
    );
    const message =
      typeof failureText === "string" || failures[0] === undefined
        ? undefined
        : failureText(failures[0].error);
    const result = new McpSchema.CallToolResult({
      isError: true,
      structuredContent: {
        error: {
          _tag: errorTag,
          operation,
          failureCount: failures.length,
          ...(message === undefined ? {} : { message }),
        },
      },
      content: [
        {
          type: "text",
          text: typeof failureText === "string" ? failureText : (message ?? `${toolName} failed.`),
        },
      ],
    });
    return Effect.logWarning(`${toolName} failed`, {
      operation,
      errorTag,
      failureCount: failures.length,
    }).pipe(Effect.as(result));
  };

const imageToolOptions =    (
  tool          ,
  handle                                                                                 ,
  operation        ,
  failureText                                 ,
) => ({
  tool: new McpSchema.Tool({
    name: tool.name,
    description: Tool.getDescription(tool),
    inputSchema: advertisedJsonSchema(tool),
    annotations: {
      ...Context.getOption(tool.annotations, Tool.Title).pipe(
        Option.map((title) => ({ title })),
        Option.getOrUndefined,
      ),
      readOnlyHint: Context.get(tool.annotations, Tool.Readonly),
      destructiveHint: Context.get(tool.annotations, Tool.Destructive),
      idempotentHint: Context.get(tool.annotations, Tool.Idempotent),
      openWorldHint: Context.get(tool.annotations, Tool.OpenWorld),
    },
  }),
  annotations: tool.annotations,
  handle: (payload             ) =>
    handle(payload).pipe(
      Effect.matchCauseEffect({
        onFailure: imageToolFailure(tool.name, operation, failureText),
        onSuccess: ({ encodedResult }) => {
          const { screenshot, ...rest } = encodedResult                   ;
          const metadata = {
            ...rest,
            screenshot: {
              mimeType: screenshot.mimeType,
              width: screenshot.width,
              height: screenshot.height,
            },
          };
          return Effect.succeed(
            new McpSchema.CallToolResult({
              isError: false,
              structuredContent: metadata,
              content: [
                { type: "text", text: JSON.stringify(metadata) },
                {
                  type: "image"         ,
                  data: new Uint8Array(Buffer.from(screenshot.data, "base64")),
                  mimeType: screenshot.mimeType,
                },
              ],
            }),
          );
        },
      }),
    ),
});

const createDeviceHttpServer = () => endConnectionsAfterClose(guardHttpResponseWriteErrors(NodeHttp.createServer()));

function guardHttpResponseWriteErrors                           (
  server   ,
  onError                           ,
)    {
  server.on("request", (_request, response) => {
    response.on("error", (error) => {
      onError?.(error);
    });
  });
  server.on("upgrade", (_request, socket) => {
    socket.on("error", (error) => {
      onError?.(error);
    });
  });
  return server;
}

function endConnectionsAfterClose                           (server   )    {
  const responsesInFlight = new WeakMap                ();
  server.on("request", (request, response) => {
    const socket = request.socket;
    responsesInFlight.set(socket, (responsesInFlight.get(socket) ?? 0) + 1);
    response.once("close", () => {
      const left = (responsesInFlight.get(socket) ?? 1) - 1;
      responsesInFlight.set(socket, left);
      if (left === 0 && !server.listening) socket.end();
    });
  });
  return server;
}

const registerImageTool = Effect.fn("McpHttpServer.registerImageTool")(function* (
  options                                     ,
) {
  const server = yield* McpServer.McpServer;
  yield* server.addTool(options);
});

const withAdvertisedSchemas = Effect.fn("McpHttpServer.withAdvertisedSchemas")(function*  
                                         
    
    
    
 (toolkit                        , registration                        ) {
  const server = yield* McpServer.McpServer;
  const tools                           = toolkit.tools;
  const advertisingServer = McpServer.McpServer.of({
    ...server,
    addTool: Effect.fn("McpServer.addTool")(function (options) {
      const tool = tools[options.tool.name];
      return server.addTool(
        tool === undefined
          ? options
          : {
              ...options,
              tool: new McpSchema.Tool({ ...options.tool, inputSchema: advertisedJsonSchema(tool) }),
            },
      );
    }),
  });
  return yield* registration.pipe(Effect.provideService(McpServer.McpServer, advertisingServer));
});

const provideRegistrationServices =           () =>
  McpServer.middleware                        ()(
    Effect.map(
      Effect.context          (),
      (services) => (effect) =>
        Effect.updateContext(effect, (request                        ) =>
          Context.merge(services, request),
        ),
    ),
  );

const deviceLeaseHeartbeat = new Uint8Array([0]);
const decodeHeader = (header                    ) => {
  if (header === undefined) return undefined;
  try {
    return decodeURIComponent(header);
  } catch {
    return undefined;
  }
};

const preflightDeviceRequest = (
  request                                     ,
  options                        ,
) =>
  Effect.gen(function* () {
    if (Deferred.isDoneUnsafe(options.stopping)) {
      return HttpServerResponse.empty({ status: 503 });
    }
    const host = request.headers.authorization === `Bearer ${options.hostToken}`;
    if (!host && request.headers.authorization !== `Bearer ${options.token}`) {
      return HttpServerResponse.empty({ status: 401 });
    }
    if (request.headers.origin !== undefined)
      return HttpServerResponse.empty({ status: 403 });
    const id = request.headers["mcp-session-id"];
    if (id !== undefined && options.isHost(id) !== host) {
      return HttpServerResponse.empty({ status: 404 });
    }
    if (request.method === "GET") {
      if (id === undefined) {
        yield* options.probed;
        return HttpServerResponse.empty({ status: 200 });
      }
      if (!options.attach(id)) return HttpServerResponse.empty({ status: 404 });
      return HttpServerResponse.stream(
        Stream.tick("15 seconds").pipe(
          Stream.map(() => deviceLeaseHeartbeat),
          Stream.prepend([deviceLeaseHeartbeat]),
          Stream.interruptWhen(Deferred.await(options.stopping)),
          Stream.ensuring(options.release(id)),
        ),
        { contentType: "application/octet-stream" },
      );
    }

    return { host };
  });

const validOwner = (owner                    )          =>
  owner !== undefined &&
  owner.length !== 0 &&
  owner === owner.trim() &&
  owner.length <= 256 &&
  !/\p{Cc}/u.test(owner);

const deviceOpenContext = (request                                     , host         , path           ) => {
  const opening =
    request.method === "POST" && request.headers["mcp-session-id"] === undefined;
  const rootHeader = request.headers["mcp-workspace-root"];
  const workspaceRoot = decodeHeader(rootHeader);
  const ownerHeader = opening ? request.headers["mcp-session-owner"] : undefined;
  const owner = decodeHeader(ownerHeader);
  if (ownerHeader !== undefined && !validOwner(owner)) return null;
  if (
    opening &&
    (workspaceRoot === undefined
      ? !host || rootHeader !== undefined
      : !path.isAbsolute(workspaceRoot))
  ) {
    return null;
  }
  return { opening, workspaceRoot, owner };
};

const handleDeviceRequest =       (
  path           ,
  next                                                            ,
  options                        ,
) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authorized = yield* preflightDeviceRequest(request, options);
    if (!("host" in authorized)) return authorized;
    const { host } = authorized;
    const context = deviceOpenContext(request, host, path);
    if (context === null) return HttpServerResponse.empty({ status: 400 });
    const { opening, workspaceRoot, owner } = context;
    const response = yield* next;
    if (opening) {
      yield* HttpEffect.appendPreResponseHandler((_request, result) => {
        const id = result.headers["mcp-session-id"];
        return id === undefined
          ? Effect.succeed(result)
          : options.open(id, workspaceRoot, host, owner).pipe(Effect.as(result));
      });
    }
    const closed = request.headers["mcp-session-id"];
    if (request.method === "DELETE" && response.status === 204 && closed !== undefined) {
      yield* options.close(closed);
    }
    return response;
  });

const deviceHttpLayer =          (
  version        ,
  registrations                      ,
  options                        ,
) =>
  McpServer.layerHttp({
    name: "t3-device",
    version,
    path: "/mcp",
    protocols: [McpProtocol.v2025_06_18],
    allowSessionTermination: true,
    registrations: registrations.pipe(
      Layer.provide(
        McpServer.middleware                            ()((effect, { sessionId }) =>
          options.call(
            sessionId,
            Effect.provideService(effect, DeviceCaller, options.caller(sessionId)),
          ),
        ).layerGlobal,
      ),
    ),
  }).pipe(
    Layer.provide(
      HttpRouter.middleware()(
        Effect.map(
          Effect.service(Path.Path),
          (path) => (next) => handleDeviceRequest(path, next, options),
        ),
      ).layer,
    ),
  );

const standaloneDeviceRegistrations = Layer.effectDiscard(
  Effect.gen(function* () {
    yield* withAdvertisedSchemas(
      standaloneStandardToolkit,
      McpServer.registerToolkit(decodeAsAdvertised(standaloneStandardToolkit)),
    );
    const screenshot = yield* decodeAsAdvertised(standaloneScreenshotToolkit);
    const services = yield* Effect.context                             ();
    yield* registerImageTool(
      imageToolOptions(
        standaloneScreenshotToolkit.tools.device_screenshot,
        (payload) =>
          Effect.withFiber((fiber) =>
            screenshot
              .handle("device_screenshot", payload)
              .pipe(
                Stream.unwrap,
                Stream.run(Sink.last()),
                Effect.flatMap(Effect.fromOption),
                Effect.provideContext(services),
                Effect.provideService(DeviceCaller, Context.getUnsafe(fiber.context, DeviceCaller)),
              ),
          ),
        "screenshot",
        deviceScreenshotFailureText,
      ),
    );
  }),
).pipe(Layer.provide(DeviceToolkit.toLayer(standaloneDeviceHandlers)));

const deviceHttpRoutes = (options                        ) => {
  const configureRegistration = Layer.effectDiscard(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      yield* server.addTool({
        tool: new McpSchema.Tool({
          name: DeviceConfigureTool.name,
          description: DeviceConfigureTool.description,
          inputSchema: advertisedJsonSchema(DeviceConfigureTool),
        }),
        annotations: Context.empty(),
        handle: options.configure,
      });
    }),
  ).pipe(
    Layer.provide(
      McpServer.visibility(({ sessionId, target }) =>
        Effect.sync(
          () =>
            target !== DeviceConfigureTool.name ||
            (sessionId !== undefined && options.isHost(sessionId) === true),
        ),
      ).layerGlobal,
    ),
  );
  return deviceHttpLayer(
    options.version,
    Layer.merge(
      configureRegistration,
      standaloneDeviceRegistrations.pipe(
        Layer.provide(provideRegistrationServices                             ().layer),
        Layer.provide(Layer.succeed(DeviceService.DeviceService, options.device)),
      ),
    ),
    options,
  );
};

export const DeviceListener = Context.Reference 
                                                                                          
 ("@dotfiles/device/DeviceListener", {
  defaultValue: () => NodeHttpServer.layer(createDeviceHttpServer, { host: "127.0.0.1", port: 0 }),
});

export const listenForDeviceMcp = Effect.fn("McpHttpServer.listenForDeviceMcp")(function* (
  options                        ,
  routes               ,
) {
  const own = deviceHttpRoutes(options);
  const listenerLayer = yield* DeviceListener;
  const listener = yield* Layer.build(
    HttpRouter.serve(routes === undefined ? own : Layer.merge(routes(options), own), {
      disableLogger: true,
    }).pipe(Layer.provideMerge(listenerLayer)),
  );
  const { address } = Context.get(listener, HttpServer.HttpServer);
  if (address._tag !== "InetAddressV4") return yield* Effect.die("Expected an IPv4 listener");
  return address.port;
});
