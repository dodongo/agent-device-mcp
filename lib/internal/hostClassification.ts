export const normalizeHostname = (host: string): string =>
  host
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/u, "");

const isLocalLoopbackHost = (host: string): boolean => {
  const normalized = normalizeHostname(host);
  if (normalized === "localhost" || normalized === "::1") return true;
  const parts = normalizeHostname(normalized).split(".").map(Number);
  return parts.length === 4 && parts[0] === 127 &&
    parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255);
};

export const isWildcardHost = (host: string | undefined): boolean =>
  host === "0.0.0.0" || host === "::" || host === "[::]";

/** An unset, loopback, or wildcard bind host shares the port that `localhost` clients reach. */
export const listensOnLoopback = (host: string | undefined): boolean =>
  host === undefined || host === "" || isWildcardHost(host) || isLocalLoopbackHost(host);
