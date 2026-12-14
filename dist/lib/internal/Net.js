import * as NodeNet from "node:net";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Context from "effect/Context";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { isWildcardHost, listensOnLoopback, normalizeHostname } from "./hostClassification.js";

const WILDCARD_PORT_ATTEMPTS = 8;

export class NetError extends Schema.TaggedError          ()("NetError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export class NetListenError extends Schema.TaggedError                ()("NetListenError", {
  host: Schema.String,
  port: Schema.Number,
  code: Schema.String,
  cause: Schema.Defect(),
}) {
           get message()         {
    return `Cannot listen on ${this.host}:${this.port} (${this.code}).`;
  }
}

const isErrnoExceptionWithCode = (
  cause         ,
             
                        
) =>
  Predicate.isObject(cause) &&
  Predicate.hasProperty(cause, "code") &&
  Predicate.isString(cause.code);

const closeServer = (server                ) => {
  try {
    server.close();
  } catch {}
};

                                  
                                                                                   

                                                                                            
                               
                 
                 
                                              

                                                                               

                                                                                     

                                                                                   

                                                                                                    
 

export class NetService extends Context.Service                             ()(
  "@dotfiles/device/internal/Net/NetService",
) {}

/** @public */
export const make = () => {
  const probeListenOnHost = (port        , host        )                                         =>
    Effect.callback                         ((resume) => {
      const server = NodeNet.createServer();
      let settled = false;

      const settle = (effect                                        ) => {
        if (settled) return;
        settled = true;
        resume(effect);
      };

      server.unref();

      server.once("error", (cause) => {
        const code = isErrnoExceptionWithCode(cause) ? cause.code : "UNKNOWN";
        // Missing IPv6 addresses or kernel support do not mean the port is occupied.
        if (code === "EADDRNOTAVAIL" || code === "EAFNOSUPPORT") {
          settle(Effect.succeed(true));
          return;
        }
        if (code === "EADDRINUSE") {
          settle(Effect.succeed(false));
          return;
        }
        settle(Effect.fail(new NetListenError({ host, port, code, cause })));
      });

      server.once("listening", () => {
        server.close(() => {
          settle(Effect.succeed(true));
        });
      });

      server.listen({ host, port });

      return Effect.sync(() => {
        closeServer(server);
      });
    });

  const hasListenerOnHost = (port        , host        )                         =>
    Effect.callback         ((resume) => {
      const socket = NodeNet.createConnection({ host, port });
      let settled = false;

      const settle = (value         ) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resume(Effect.succeed(value));
      };

      socket.unref();
      socket.setTimeout(250);
      socket.once("connect", () => {
        settle(true);
      });
      socket.once("error", () => {
        settle(false);
      });
      socket.once("timeout", () => {
        settle(false);
      });

      return Effect.sync(() => {
        socket.destroy();
      });
    });

  const reserveLoopbackPort = (host = "127.0.0.1")                                  =>
    Effect.callback                  ((resume) => {
      const probe = NodeNet.createServer();
      let settled = false;

      const settle = (effect                                 ) => {
        if (settled) return;
        settled = true;
        resume(effect);
      };

      probe.once("error", (cause) => {
        settle(Effect.fail(new NetError({ message: "Failed to reserve loopback port", cause })));
      });

      probe.listen(0, host, () => {
        const address = probe.address();
        const port = typeof address === "object" && address !== null ? address.port : 0;
        probe.close(() => {
          if (port > 0) {
            settle(Effect.succeed(port));
            return;
          }
          settle(Effect.fail(new NetError({ message: "Failed to reserve loopback port" })));
        });
      });

      return Effect.sync(() => {
        closeServer(probe);
      });
    });

  return makeWithProbes({ probeListenOnHost, hasListenerOnHost, reserveLoopbackPort });
};

export const makeWithProbes = ({ probeListenOnHost, hasListenerOnHost, reserveLoopbackPort }                                                                                          )                  => {
  const canListenOnHost = (port        , host        )                         =>
    probeListenOnHost(port, host).pipe(
      Effect.catchTags({ NetListenError: () => Effect.succeed(false) }),
    );

  const isPortAvailableOnLoopback = Effect.fn("Net.isPortAvailableOnLoopback")(function* (
    port        ,
  )                            {
    const hasListener = yield* Effect.zipWith(
      hasListenerOnHost(port, "127.0.0.1"),
      hasListenerOnHost(port, "::1"),
      (ipv4, ipv6) => ipv4 || ipv6,
    );
    if (hasListener) {
      return false;
    }

    return yield* Effect.zipWith(
      canListenOnHost(port, "127.0.0.1"),
      canListenOnHost(port, "::1"),
      (ipv4, ipv6) => ipv4 && ipv6,
    );
  });

  const isPortAvailableForHost = Effect.fn("Net.isPortAvailableForHost")(function* (
    port        ,
    host                    ,
  )                            {
    if (host === undefined || listensOnLoopback(host)) {
      return yield* isPortAvailableOnLoopback(port);
    }
    if (yield* hasListenerOnHost(port, host)) {
      return false;
    }
    return yield* canListenOnHost(port, host);
  });

  const reusablePort = (preferred        , host                    , wildcardHost                    ) =>
    Effect.gen(function* () {
      if (!(preferred > 0)) return undefined;
      if (!(yield* isPortAvailableForHost(preferred, host))) return undefined;
      if (wildcardHost !== undefined && !(yield* canListenOnHost(preferred, wildcardHost)))
        return undefined;
      return preferred;
    });

  const findAvailablePort = (preferred        , host         ) =>
    Effect.gen(function* () {
      const wildcardHost =
        host !== undefined && (host === "" || isWildcardHost(host))
          ? normalizeHostname(host)
          : undefined;
      const reusable = yield* reusablePort(preferred, host, wildcardHost);
      if (reusable !== undefined) return reusable;
      if (wildcardHost === undefined) {
        return yield* reserveLoopbackPort(listensOnLoopback(host) ? undefined : host);
      }

      // A wildcard bind can succeed while another address family owns the localhost port.
      for (let attempt = 0; attempt < WILDCARD_PORT_ATTEMPTS; attempt += 1) {
        const port = yield* reserveLoopbackPort(wildcardHost);
        if (yield* isPortAvailableOnLoopback(port)) return port;
      }
      return yield* new NetError({ message: "Failed to find an available wildcard port" });
    });

  return {
    canListenOnHost,
    probeListenOnHost,
    isPortAvailableOnLoopback,
    hasListenerOnHost,
    reserveLoopbackPort,
    findAvailablePort: Effect.fn("Net.findAvailablePort")((preferred, host) =>
      findAvailablePort(preferred, host),
    ),
  }                          ;
};

export const layer = Layer.sync(NetService, make);
