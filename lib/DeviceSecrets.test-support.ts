import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { DeviceSecrets } from "./DeviceSecrets.ts";
import { SecretReference } from "./secretValue.ts";

class SettingsSecretUnresolvedError extends Schema.TaggedError<SettingsSecretUnresolvedError>()(
  "SettingsSecretUnresolvedError",
  { provider: Schema.String },
) {
  override get message(): string {
    return `Could not read the credential from the secret provider "${this.provider}". Unlock or fix it in Settings, then try again.`;
  }
}

export const layerTestSecrets = (
  entries: readonly (SecretReference & {
    readonly value: string | (() => string | undefined);
  })[] = [],
) =>
  Layer.sync(DeviceSecrets, () => {
    const values = new Map<string, string | (() => string | undefined)>();
    for (const entry of entries) {
      const { provider, reference } = SecretReference.make(entry);
      const key = `${provider}:${reference}`;
      if (values.has(key)) throw new Error(`Duplicate secret reference for ${provider}`);
      values.set(key, entry.value);
    }
    return {
      require: Effect.fn("DeviceSecrets.require")(function* (input) {
        if (typeof input === "string") return input;
        const { provider, reference } = SecretReference.make(input);
        const value = values.get(`${provider}:${reference}`);
        const secret = typeof value === "function" ? value() : value;
        if (secret === undefined || secret.trim() === "") {
          return yield* new SettingsSecretUnresolvedError({ provider });
        }
        return secret;
      }),
    };
  });
