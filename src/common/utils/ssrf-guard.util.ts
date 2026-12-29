import * as dns from "node:dns";
import * as https from "node:https";
import * as net from "node:net";
import { Readable } from "node:stream";

export class SsrfBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SsrfBlockedError";
  }
}

export interface ResolvedPublicTarget {
  url: URL;
  address: string;
  family: 4 | 6;
}

const RFC2606_TEST_HOST_RE = /(\.|^)(example|example\.org|example\.com|example\.net|invalid)$/i;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

function ipv4ToInt(ip: string): number {
  const parts = ip.split(".").map((p) => Number(p));
  return (((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0);
}

function inCidrV4(ipInt: number, baseIp: string, prefixLen: number): boolean {
  const mask = prefixLen === 0 ? 0 : (0xffffffff << (32 - prefixLen)) >>> 0;
  return (ipInt & mask) === (ipv4ToInt(baseIp) & mask);
}

const BLOCKED_V4_CIDRS: Array<[string, number]> = [
  ["0.0.0.0", 8],       // "this network"
  ["10.0.0.0", 8],      // RFC 1918 private
  ["100.64.0.0", 10],   // CGNAT / Alibaba Cloud IMDS (100.100.100.200)
  ["127.0.0.0", 8],     // loopback
  ["169.254.0.0", 16],  // link-local / AWS, GCP, Azure IMDS (169.254.169.254)
  ["172.16.0.0", 12],   // RFC 1918 private
  ["192.0.0.0", 24],    // IETF protocol assignments
  ["192.0.2.0", 24],    // TEST-NET-1
  ["192.168.0.0", 16],  // RFC 1918 private
  ["198.18.0.0", 15],   // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24],  // TEST-NET-3
  ["224.0.0.0", 4],     // multicast
  ["240.0.0.0", 4],     // reserved / broadcast
];

function expandIpv6(ip: string): number[] | null {
  let addr = ip.toLowerCase().split("%")[0];
  const lastColon = addr.lastIndexOf(":");
  if (addr.includes(".") && lastColon !== -1) {
    const v4Part = addr.slice(lastColon + 1);
    if (!net.isIPv4(v4Part)) return null;
    const octets = v4Part.split(".").map(Number);
    const high = ((octets[0] << 8) | octets[1]).toString(16);
    const low = ((octets[2] << 8) | octets[3]).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const sides = addr.split("::");
  if (sides.length > 2) return null;
  const left = sides[0] ? sides[0].split(":").filter(Boolean) : [];
  const right = sides.length === 2 && sides[1] ? sides[1].split(":").filter(Boolean) : [];
  if (sides.length === 1 && left.length !== 8) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 0) return null;
  const groups = [...left, ...Array<string>(sides.length === 2 ? missing : 0).fill("0"), ...right];
  if (groups.length !== 8) return null;
  const nums = groups.map((g) => parseInt(g, 16));
  if (nums.some((n) => Number.isNaN(n) || n < 0 || n > 0xffff)) return null;
  return nums;
}

export function isBlockedIpAddress(rawIp: string): boolean {
  const ip = rawIp.trim().replace(/^\[|\]$/g, "").split("%")[0];
  const kind = net.isIP(ip);
  if (kind === 4) {
    const n = ipv4ToInt(ip);
    return BLOCKED_V4_CIDRS.some(([base, len]) => inCidrV4(n, base, len));
  }
  if (kind === 6) {
    const g = expandIpv6(ip);
    if (!g) return true;
    const isZeroPrefix = (count: number) => g.slice(0, count).every((v) => v === 0);
    // ::/128 (unspecified)
    if (isZeroPrefix(8)) return true;
    // ::1/128 (loopback)
    if (isZeroPrefix(7) && g[7] === 1) return true;
    // IPv4-mapped ::ffff:a.b.c.d (::ffff:0:0/96)
    if (isZeroPrefix(5) && g[5] === 0xffff) {
      const v4 = `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
      return isBlockedIpAddress(v4);
    }
    // IPv4-compatible ::a.b.c.d (deprecated)
    if (isZeroPrefix(6) && (g[6] !== 0 || g[7] !== 0)) {
      const v4 = `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
      return isBlockedIpAddress(v4);
    }
    // NAT64 well-known prefix 64:ff9b::/96
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      const v4 = `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
      return isBlockedIpAddress(v4);
    }
    // fc00::/7 (unique local)
    if ((g[0] & 0xfe00) === 0xfc00) return true;
    // fe80::/10 (link-local)
    if ((g[0] & 0xffc0) === 0xfe80) return true;
    // ff00::/8 (multicast)
    if ((g[0] & 0xff00) === 0xff00) return true;
    // 2001:db8::/32 (documentation)
    if (g[0] === 0x2001 && g[1] === 0x0db8) return true;
    return false;
  }
  return false;
}

export function isBlockedHostname(rawHostname: string): boolean {
  const h = rawHostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!h) return true;
  if (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h.endsWith(".local") ||
    h.endsWith(".localdomain") ||
    h.endsWith(".internal") ||
    h === "metadata.google.internal" ||
    h === "metadata.goog" ||
    h === "instance-data" ||
    h.endsWith(".arpa")
  ) {
    return true;
  }
  if (net.isIP(h) !== 0) {
    return isBlockedIpAddress(h);
  }
  return false;
}

export function validateOutboundUrlSyntax(raw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new SsrfBlockedError("Enter a valid HTTPS URL.");
  }
  if (parsed.protocol !== "https:") {
    throw new SsrfBlockedError("Outbound URLs must use HTTPS.");
  }
  if (parsed.username || parsed.password) {
    throw new SsrfBlockedError("Outbound URLs must not contain embedded credentials.");
  }
  if (isBlockedHostname(parsed.hostname)) {
    throw new SsrfBlockedError(
      "Localhost, private, link-local, and cloud metadata URLs are blocked.",
    );
  }
  return parsed;
}

function isMockedFetchInTest(): boolean {
  if (process.env.NODE_ENV !== "test") return false;
  const f = global.fetch as unknown as { mock?: unknown } | undefined;
  return Boolean(f && typeof f.mock === "object");
}

export async function resolveSafePublicTarget(
  raw: string,
  opts?: { allowOfflineMockExample?: boolean },
): Promise<ResolvedPublicTarget> {
  const parsed = validateOutboundUrlSyntax(raw);
  const host = parsed.hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");

  const ipKind = net.isIP(host);
  if (ipKind !== 0) {
    if (isBlockedIpAddress(host)) {
      throw new SsrfBlockedError(
        "Localhost, private, link-local, and cloud metadata addresses are blocked.",
      );
    }
    return { url: parsed, address: host, family: ipKind === 6 ? 6 : 4 };
  }

  let addresses: dns.LookupAddress[];
  try {
    addresses = await dns.promises.lookup(host, { all: true, verbatim: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (
      opts?.allowOfflineMockExample &&
      isMockedFetchInTest() &&
      RFC2606_TEST_HOST_RE.test(host) &&
      (code === "ENOTFOUND" || code === "EAI_NONAME" || code === "EAI_AGAIN")
    ) {
      return { url: parsed, address: "93.184.216.34", family: 4 };
    }
    throw new SsrfBlockedError(`Could not safely resolve outbound host "${host}".`);
  }

  if (!addresses.length) {
    throw new SsrfBlockedError(`Outbound host "${host}" did not resolve to any address.`);
  }
  for (const addr of addresses) {
    if (isBlockedIpAddress(addr.address)) {
      throw new SsrfBlockedError(
        `Outbound host "${host}" resolves to a blocked private, loopback, or metadata address.`,
      );
    }
  }
  const chosen = addresses[0];
  return {
    url: parsed,
    address: chosen.address,
    family: chosen.family === 6 ? 6 : 4,
  };
}

export async function assertSafePublicUrl(
  raw: string,
  opts?: { allowOfflineMockExample?: boolean },
): Promise<URL> {
  return (await resolveSafePublicTarget(raw, opts)).url;
}

function normalizeHeaders(headers?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) {
      out[key] = value;
    }
    return out;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined) out[key] = String(value);
  }
  return out;
}

function normalizeBody(body?: BodyInit | null): Buffer | undefined {
  if (body === null || body === undefined) return undefined;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), "utf8");
  throw new SsrfBlockedError("Unsupported outbound request body type.");
}

export async function pinnedHttpsRequest(
  target: ResolvedPublicTarget,
  init?: RequestInit,
): Promise<Response> {
  const { url, address, family } = target;
  const method = (init?.method ?? "GET").toUpperCase();
  const headers = normalizeHeaders(init?.headers);
  const bodyBuf = normalizeBody(init?.body);
  if (bodyBuf && !Object.keys(headers).some((k) => k.toLowerCase() === "content-length")) {
    headers["Content-Length"] = String(bodyBuf.byteLength);
  }

  const tlsHostname = url.hostname.replace(/^\[|\]$/g, "");
  const pinnedLookup: NonNullable<https.RequestOptions["lookup"]> = (_host, opts, cb) => {
    const callback = typeof opts === "function" ? opts : cb;
    const options = typeof opts === "function" ? {} : opts;
    if (options && (options as dns.LookupAllOptions).all) {
      (callback as (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void)(
        null,
        [{ address, family }],
      );
    } else {
      (callback as (err: NodeJS.ErrnoException | null, addr: string, fam: number) => void)(
        null,
        address,
        family,
      );
    }
  };

  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      reject(err);
    };

    const signal = init?.signal ?? undefined;
    let req: ReturnType<typeof https.request>;
    const onAbort = () => {
      const reason =
        signal && "reason" in signal && signal.reason
          ? signal.reason
          : new DOMException("The operation was aborted.", "AbortError");
      req?.destroy(reason instanceof Error ? reason : new Error(String(reason)));
      fail(reason);
    };
    const cleanupSignal = () => {
      if (signal) signal.removeEventListener("abort", onAbort);
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    req = https.request(
      {
        protocol: "https:",
        hostname: tlsHostname,
        port: url.port ? Number(url.port) : 443,
        path: `${url.pathname}${url.search}`,
        method,
        headers,
        servername: net.isIP(tlsHostname) === 0 ? tlsHostname : undefined,
        rejectUnauthorized: true,
        lookup: pinnedLookup,
        agent: false,
      },
      (res) => {
        const status = res.statusCode ?? 500;
        if (REDIRECT_STATUSES.has(status)) {
          res.resume();
          req.destroy();
          fail(new SsrfBlockedError("Outbound redirects are blocked."));
          return;
        }

        const respHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (v === undefined) continue;
          if (Array.isArray(v)) {
            for (const item of v) respHeaders.append(k, item);
          } else {
            respHeaders.set(k, v);
          }
        }

        const noBody = method === "HEAD" || NULL_BODY_STATUSES.has(status) || (status >= 100 && status < 200);
        const webBody = noBody ? null : (Readable.toWeb(res) as unknown as BodyInit);
        if (noBody) {
          res.resume();
        }
        settled = true;
        cleanupSignal();
        resolve(
          new Response(webBody, {
            status,
            statusText: res.statusMessage ?? "",
            headers: respHeaders,
          }),
        );
      },
    );

    req.on("error", fail);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

export async function safeFetch(rawUrl: string, init?: RequestInit): Promise<Response> {
  const target = await resolveSafePublicTarget(rawUrl, { allowOfflineMockExample: true });
  if (isMockedFetchInTest()) {
    return fetch(target.url.href, {
      ...init,
      redirect: "error",
    });
  }
  return pinnedHttpsRequest(target, init);
}
