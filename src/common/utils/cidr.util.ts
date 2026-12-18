import * as net from "node:net";

function stripIpv4Mapped(ip: string): string {
  const trimmed = ip.trim();
  if (trimmed.startsWith("::ffff:")) {
    const candidate = trimmed.slice(7);
    if (net.isIPv4(candidate)) return candidate;
  }
  return trimmed;
}

function ipv4ToInt(ip: string): number | null {
  if (!net.isIPv4(ip)) return null;
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
    return null;
  }
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

function expandIpv6(ip: string): bigint | null {
  if (!net.isIPv6(ip)) return null;
  const noZone = ip.split("%")[0].toLowerCase();
  const [leftRaw, rightRaw] = noZone.split("::");
  if (noZone.split("::").length > 2) return null;

  const parseSide = (side: string): number[] => {
    if (!side) return [];
    const tokens = side.split(":");
    const out: number[] = [];
    for (const tok of tokens) {
      if (tok.includes(".")) {
        const v4 = ipv4ToInt(tok);
        if (v4 === null) return [-1];
        out.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else {
        out.push(Number.parseInt(tok || "0", 16));
      }
    }
    return out;
  };

  const left = parseSide(leftRaw ?? "");
  const right = rightRaw !== undefined ? parseSide(rightRaw) : [];
  if (left.some((n) => !Number.isFinite(n) || n < 0) || right.some((n) => !Number.isFinite(n) || n < 0)) {
    return null;
  }

  const missing = 8 - (left.length + right.length);
  if (missing < 0 || (rightRaw === undefined && missing !== 0)) return null;
  const groups = [...left, ...Array<number>(missing).fill(0), ...right];
  let acc = 0n;
  for (const g of groups) {
    acc = (acc << 16n) + BigInt(g);
  }
  return acc;
}

export function isIpInCidr(rawIp: string, cidrOrIp: string): boolean {
  const ip = stripIpv4Mapped(rawIp);
  const trimmed = cidrOrIp.trim();
  if (!trimmed) return false;

  const hasSlash = trimmed.includes("/");
  const [netRaw, prefixRaw] = hasSlash ? trimmed.split("/") : [trimmed, ""];
  const network = stripIpv4Mapped(netRaw);

  if (net.isIPv4(ip) && net.isIPv4(network)) {
    const prefix = hasSlash ? Number(prefixRaw) : 32;
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
    const ipInt = ipv4ToInt(ip);
    const netInt = ipv4ToInt(network);
    if (ipInt === null || netInt === null) return false;
    if (prefix === 0) return true;
    const mask = (~0 << (32 - prefix)) >>> 0;
    return (ipInt & mask) === (netInt & mask);
  }

  if (net.isIPv6(ip) && net.isIPv6(network)) {
    const prefix = hasSlash ? Number(prefixRaw) : 128;
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 128) return false;
    const ipBig = expandIpv6(ip);
    const netBig = expandIpv6(network);
    if (ipBig === null || netBig === null) return false;
    if (prefix === 0) return true;
    const shift = BigInt(128 - prefix);
    return (ipBig >> shift) === (netBig >> shift);
  }

  return false;
}

export function isIpAllowedByCidrs(rawIp: string, cidrs: string[]): boolean {
  if (!cidrs || cidrs.length === 0) return true;
  if (!rawIp) return false;
  return cidrs.some((cidr) => isIpInCidr(rawIp, cidr));
}
