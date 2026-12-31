type Bucket = { count: number; reset: number };

const buckets = new Map<string, Bucket>();

export function takeLimit(name: string, max: number, windowMs: number): boolean {
  const now = Date.now();
  const current = buckets.get(name);
  if (!current || now >= current.reset) {
    buckets.set(name, { count: 1, reset: now + windowMs });
    return true;
  }
  if (current.count >= max) return false;
  current.count += 1;
  return true;
}

export function clientAddress(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  if (forwarded) return forwarded.slice(0, 128);
  const realIp = request.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp.slice(0, 128);
  return "unknown";
}
