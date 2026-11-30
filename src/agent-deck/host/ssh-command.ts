const SAFE_SSH_HOST_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._@:-]{0,127}$/;

/**
 * Validates an SSH destination host/user@host string.
 * Rejects leading dashes (OpenSSH option injection like `-oProxyCommand=...`),
 * whitespace, quotes, and control characters.
 */
export function isValidSshHost(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\0")) return false;
  return SAFE_SSH_HOST_PATTERN.test(trimmed);
}

/**
 * Wraps a single argument in POSIX single quotes so remote login shells invoked
 * by OpenSSH cannot interpret `;`, `&&`, `|`, `` ` ``, `$()`, spaces, or globs.
 */
export function posixShellQuote(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

export interface SshInvocationSpec {
  readonly command: "ssh";
  readonly args: readonly string[];
}

/**
 * Builds a hardened `ssh` argv tuple with `BatchMode=yes`, `--` option terminator,
 * validated host, and a single POSIX-shell-quoted remote command string.
 */
export function buildSshInvocation(
  sshHost: string,
  remoteCommand: string,
  remoteArgs: readonly string[],
): SshInvocationSpec {
  const host = sshHost.trim();
  if (!isValidSshHost(host)) {
    throw new Error(`Invalid SSH host: ${sshHost}`);
  }
  const remoteLine = [remoteCommand, ...remoteArgs].map(posixShellQuote).join(" ");
  return Object.freeze({
    command: "ssh",
    args: Object.freeze(["-o", "BatchMode=yes", "--", host, remoteLine]),
  });
}
