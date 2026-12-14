import { createServer } from "node:net";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { networkContract } from "./Net.test-support.ts";
import { layer } from "./Net.ts";

it.live("NetService: matches an occupied loopback socket", () =>
  Effect.gen(function* () {
    const server = createServer((socket) => socket.destroy());
    yield* Effect.addFinalizer(() =>
      Effect.callback<void>((resume) => {
        server.close((error) => resume(error ? Effect.die(error) : Effect.void));
      }),
    );
    yield* Effect.callback<void>((resume) => {
      server.once("error", (error) => resume(Effect.die(error)));
      server.listen(0, "127.0.0.1", () => resume(Effect.void));
    });
    const address = server.address();
    if (!address || typeof address === "string") return yield* Effect.die("Expected an IP socket");
    yield* networkContract(address.port);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
