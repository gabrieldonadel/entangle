import { DEFAULT_PORT } from './constants';

/**
 * Reads an address the user typed: an IPv4 address or a host name, with an
 * optional port. Returns null for anything that cannot be dialed, because a
 * WebSocket to a malformed host may never report an error.
 */
export function parseAddress(text: string): { host: string; port: number } | null {
  const match = /^([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)\.?(?::(\d{1,5}))?$/i.exec(text.trim());
  if (!match) return null;
  const host = match[1].toLowerCase();
  if (host.includes('..')) return null;
  // All digits and dots means an IPv4 address, so it has to be a whole one.
  if (/^[\d.]+$/.test(host)) {
    const octets = host.split('.');
    if (octets.length !== 4 || octets.some((octet) => octet === '' || Number(octet) > 255)) {
      return null;
    }
  }
  const port = match[2] ? Number(match[2]) : DEFAULT_PORT;
  if (port < 1 || port > 65535) return null;
  return { host, port };
}

/** True for a Tailscale IPv4 address (100.64.0.0/10) or a MagicDNS name. */
export function isTailscaleHost(host: string): boolean {
  if (host.endsWith('.ts.net')) return true;
  const octets = /^100\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(host);
  return octets != null && Number(octets[1]) >= 64 && Number(octets[1]) <= 127;
}
