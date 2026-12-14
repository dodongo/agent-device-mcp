import * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import * as NodeOS from "node:os";
import * as NodeSea from "node:sea";

export const Platform = Context.Reference                 (
  "@dotfiles/device/internal/HostProcess/Platform",
  {
    defaultValue: () => NodeOS.platform(),
  },
);

export const HomeDirectory = Context.Reference        (
  "@dotfiles/device/internal/HostProcess/HomeDirectory",
  {
    defaultValue: () => NodeOS.homedir(),
  },
);

export const Environment = Context.Reference                   (
  "@dotfiles/device/internal/HostProcess/Environment",
  {
    defaultValue: () => process.env,
  },
);

export const WorkingDirectory = Context.Reference        (
  "@dotfiles/device/internal/HostProcess/WorkingDirectory",
  {
    defaultValue: () => process.cwd(),
  },
);

export const ExecutablePath = Context.Reference        (
  "@dotfiles/device/internal/HostProcess/ExecutablePath",
  {
    defaultValue: () => process.execPath,
  },
);

export const Signal = Context.Reference                     (
  "@dotfiles/device/internal/HostProcess/Signal",
  { defaultValue: () => process.kill.bind(process) },
);

export const ProcessId = Context.Reference        ("@dotfiles/device/internal/HostProcess/ProcessId", {
  defaultValue: () => process.pid,
});

export const IsExecutable = Context.Reference         (
  "@dotfiles/device/internal/HostProcess/IsExecutable",
  {
    defaultValue: () => NodeSea.isSea(),
  },
);

export class HostnameLookupError extends Schema.TaggedError                     ()(
  "HostnameLookupError",
  { hostname: Schema.String, cause: Schema.Defect() },
) {
           get message()         {
    return `Could not resolve ${this.hostname}.`;
  }
}

export const UserId = Context.Reference                    (
  "@dotfiles/device/internal/HostProcess/UserId",
  {
    defaultValue: () => process.getuid?.(),
  },
);
