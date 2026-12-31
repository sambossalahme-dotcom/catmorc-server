export type Geometry = {
  shotW: number;
  shotH: number;
  deviceW: number;
  deviceH: number;
  orientation: "portrait" | "landscape";
  scaleX: number;
  scaleY: number;
};

export type Point = { x: number; y: number };

function numberOf(record: Record<string, unknown> | null, keys: string[]): number {
  if (!record) return 0;
  for (const key of keys) {
    const value = Number(record[key]);
    if (Number.isFinite(value) && value > 0) return value;
  }
  return 0;
}

export function readDeviceHint(content: unknown): { width: number; height: number } | null {
  const text = typeof content === "string" ? content : "";
  const match = text.match(/device\s*[:=]\s*(\d{2,5})\s*x\s*(\d{2,5})/i);
  if (match) return { width: Number(match[1]), height: Number(match[2]) };
  if (!content || typeof content !== "object" || Array.isArray(content)) return null;
  const record = content as Record<string, unknown>;
  const width = numberOf(record, ["deviceWidth", "device_width", "screenWidth", "screen_width"]);
  const height = numberOf(record, ["deviceHeight", "device_height", "screenHeight", "screen_height"]);
  return width && height ? { width, height } : null;
}

export function inferGeometry(shotW: number, shotH: number, hint: { width: number; height: number } | null = null): Geometry {
  const landscape = shotW > shotH;
  const deviceW = hint?.width || (landscape ? 1600 : 720);
  const deviceH = hint?.height || (landscape ? 720 : 1600);
  return {
    shotW,
    shotH,
    deviceW,
    deviceH,
    orientation: deviceW > deviceH ? "landscape" : "portrait",
    scaleX: shotW > 0 ? deviceW / shotW : 1,
    scaleY: shotH > 0 ? deviceH / shotH : 1,
  };
}

export function sameGeometry(a: Geometry | null, b: Geometry): boolean {
  if (!a) return false;
  return a.shotW === b.shotW && a.shotH === b.shotH && a.orientation === b.orientation && a.deviceW === b.deviceW && a.deviceH === b.deviceH;
}

export function toDevice(geometry: Geometry, point: Point): Point {
  return { x: Math.round(point.x * geometry.scaleX), y: Math.round(point.y * geometry.scaleY) };
}

export function logGeometry(geometry: Geometry): void {
  console.log(JSON.stringify({
    event: "phone_geometry",
    shot: `${geometry.shotW}x${geometry.shotH}`,
    device: `${geometry.deviceW}x${geometry.deviceH}`,
    orientation: geometry.orientation,
    scale_x: Number(geometry.scaleX.toFixed(4)),
    scale_y: Number(geometry.scaleY.toFixed(4)),
  }));
}

export function logTap(name: string, args: Record<string, unknown>): void {
  const numbers: Record<string, number> = {};
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === "number") numbers[key] = value;
  }
  console.log(JSON.stringify({ event: "phone_action", name, ...numbers }));
}
