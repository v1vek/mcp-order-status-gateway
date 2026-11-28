import { z } from "zod";

export interface Partner {
  partner_id: string;
  retailers: readonly string[];
}

export class ConfigError extends Error {}

const PartnersSchema = z.record(
  z.string().regex(/^[0-9a-f]{64}$/),
  z.strictObject({ partner_id: z.string().min(1), retailers: z.array(z.string().min(1)).min(1) }),
);

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Cached per isolate, keyed by the raw value so a changed secret is picked up.
let cache: { raw: string; partners: Map<string, Partner> } | undefined;

export function parsePartners(raw: string | undefined): Map<string, Partner> {
  if (cache && cache.raw === raw) return cache.partners;
  let parsed;
  try {
    parsed = PartnersSchema.safeParse(JSON.parse(raw ?? ""));
  } catch {
    throw new ConfigError("PARTNERS is not valid JSON");
  }
  if (!parsed.success) throw new ConfigError("PARTNERS does not match the expected shape");
  const partners = new Map(Object.entries(parsed.data));
  cache = { raw: raw ?? "", partners };
  return partners;
}

// With OAuth, authenticate() would read the partner from the verified token props; tool code stays the same.
export async function authenticate(req: Request, env: Pick<Env, "PARTNERS">): Promise<Partner | null> {
  const partners = parsePartners(env.PARTNERS);
  const match = /^Bearer +(\S+)$/i.exec(req.headers.get("authorization") ?? "");
  if (!match) return null;
  return partners.get(await sha256Hex(match[1]!)) ?? null;
}
