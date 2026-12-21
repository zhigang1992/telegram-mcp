import os from 'node:os';

/**
 * Host-header validation against DNS rebinding. A rebinding page
 * makes the victim's browser send requests to the daemon with the attacker's
 * domain in the Host header; without a check the daemon answers (at least the
 * /health liveness oracle). We accept only Host values that are the configured
 * bind address, a loopback name, or — when bound to a wildcard — one of this
 * machine's own interface addresses.
 */

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

function isLoopback(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (LOOPBACK_HOSTS.has(h)) return true;
  return /^127(\.\d{1,3}){3}$/.test(h); // 127.0.0.0/8
}

function isWildcard(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  return h === '' || h === '*' || h === '0.0.0.0' || h === '::';
}

function normalize(host: string): string {
  return host.toLowerCase().replace(/^\[|\]$/g, '');
}

let localIps: Set<string> | null = null;
function ownInterfaceAddresses(): Set<string> {
  if (localIps) return localIps;
  localIps = new Set();
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) localIps.add(normalize(a.address));
  }
  return localIps;
}

/**
 * True when the request's Host header may reach this listener bound to
 * `configuredHost`. Loopback Hosts are always fine (a browser can only put
 * the URL's host in Host, so a rebinding page cannot impersonate one).
 */
export function hostAllowed(hostHeader: string | null, configuredHost: string): boolean {
  if (!hostHeader) return false;
  let hostname: string;
  try {
    hostname = normalize(new URL(`http://${hostHeader}`).hostname);
  } catch {
    return false;
  }
  if (hostname === normalize(configuredHost)) return true;
  if (isLoopback(hostname)) return true;
  if (isWildcard(configuredHost)) return ownInterfaceAddresses().has(hostname);
  return false;
}
