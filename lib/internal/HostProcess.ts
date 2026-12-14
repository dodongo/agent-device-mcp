import * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import * as NodeOS from "node:os";
import * as NodeSea from "node:sea";

export const Platform = Context.Reference<NodeJS.Platform>(
  "@dotfiles/device/internal/HostProcess/Platform",
  {
    defaultValue: () => NodeOS.platform(),
  },
);

export const HomeDirectory = Context.Reference<string>(
  "@dotfiles/device/internal/HostProcess/HomeDirectory",
  {
    defaultValue: () => NodeOS.homedir(),
  },
);

export const Environment = Context.Reference<NodeJS.ProcessEnv>(
  "@dotfiles/device/internal/HostProcess/Environment",
  {
    defaultValue: () => process.env,
  },
);

export const WorkingDirectory = Context.Reference<string>(
  "@dotfiles/device/internal/HostProcess/WorkingDirectory",
  {
    defaultValue: () => process.cwd(),
  },
);

export const ExecutablePath = Context.Reference<string>(
  "@dotfiles/device/internal/HostProcess/ExecutablePath",
  {
    defaultValue: () => process.execPath,
  },
);

export const Signal = Context.Reference<typeof process.kill>(
  "@dotfiles/device/internal/HostProcess/Signal",
  { defaultValue: () => process.kill.bind(process) },
);

export const ProcessId = Context.Reference<number>("@dotfiles/device/internal/HostProcess/ProcessId", {
  defaultValue: () => process.pid,
});

export const IsExecutable = Context.Reference<boolean>(
  "@dotfiles/device/internal/HostProcess/IsExecutable",
  {
    defaultValue: () => NodeSea.isSea(),
  },
);

export class HostnameLookupError extends Schema.TaggedError<HostnameLookupError>()(
  "HostnameLookupError",
  { hostname: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not resolve ${this.hostname}.`;
  }
}

export const UserId = Context.Reference<number | undefined>(
  "@dotfiles/device/internal/HostProcess/UserId",
  {
    defaultValue: () => process.getuid?.(),
  },
);
