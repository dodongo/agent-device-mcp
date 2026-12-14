import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { inlineSecrets } from "./deviceMcp.ts";
import { DeviceSecrets } from "./DeviceSecrets.ts";
import { layerTestSecrets } from "./DeviceSecrets.test-support.ts";
import { SecretProviderId } from "./secretValue.ts";

const source = { provider: SecretProviderId.make("store"), reference: "backend/token" };

it.effect.each([inlineSecrets, layerTestSecrets()])(
  "DeviceSecrets: passes inline credentials through and reports unavailable providers (%#)",
  (layer) =>
    Effect.gen(function* () {
      const secrets = yield* DeviceSecrets;
      expect(yield* secrets.require("inline")).toBe("inline");
      expect(yield* secrets.require("")).toBe("");
      const error = yield* Effect.flip(secrets.require(source));
      expect(error._tag).toBe("SettingsSecretUnresolvedError");
      expect(error.message).toContain(source.provider);
      expect(error.message).not.toContain(source.reference);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "DeviceSecrets: scopes references by provider and retries missing or blank credentials",
  () =>
    Effect.gen(function* () {
      let token: string | undefined;
      const other = { ...source, provider: SecretProviderId.make("other") };
      yield* Effect.gen(function* () {
        const secrets = yield* DeviceSecrets;
        expect(yield* secrets.require(other)).toBe("second");
        expect((yield* Effect.flip(secrets.require(source)))._tag).toBe(
          "SettingsSecretUnresolvedError",
        );
        token = "  ";
        expect((yield* Effect.flip(secrets.require(source)))._tag).toBe(
          "SettingsSecretUnresolvedError",
        );
        token = "first";
        expect(yield* secrets.require(source)).toBe("first");
      }).pipe(
        Effect.provide(
          layerTestSecrets([
            { ...source, value: () => token },
            { ...other, value: "second" },
          ]),
        ),
      );
    }),
);

it.effect("DeviceSecrets: rejects duplicate and malformed references", () =>
  Effect.gen(function* () {
    const entry = { ...source, value: "one" };
    for (const entries of [[entry, entry], [{ ...entry, reference: "" }]]) {
      expect(
        (yield* Effect.exit(Effect.provide(DeviceSecrets, layerTestSecrets(entries))))._tag,
      ).toBe("Failure");
    }
  }),
);
