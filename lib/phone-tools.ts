export type PhoneTool = {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
};

const PHONE_HINT =
  /screenshot|screen|capture|ui[_-]?tree|accessibility|tap|click|swipe|scroll|drag|press|type|input|open[_-]?app|launch|back|home|gesture|touch/i;

export function isPhoneTool(tool: PhoneTool): boolean {
  if (/browser/i.test(tool.name)) return false;
  return PHONE_HINT.test(`${tool.name} ${tool.description ?? ""}`);
}

export function phoneToolsOf(tools: PhoneTool[]): PhoneTool[] {
  return tools.filter(isPhoneTool);
}

function propsOf(tool: PhoneTool): Record<string, unknown> {
  const params = tool.parameters;
  if (params && typeof params.properties === "object" && params.properties) {
    return params.properties as Record<string, unknown>;
  }
  return {};
}

export function findPhoneTool(tools: PhoneTool[], pattern: RegExp): PhoneTool | null {
  return tools.find((tool) => pattern.test(tool.name) || pattern.test(tool.description ?? "")) ?? null;
}

export function pickProp(tool: PhoneTool, candidates: string[]): string {
  const names = Object.keys(propsOf(tool));
  for (const candidate of candidates) {
    const hit = names.find((name) => name.toLowerCase() === candidate.toLowerCase());
    if (hit) return hit;
  }
  return "";
}

export function usesRatio(tool: PhoneTool, key: string): boolean {
  const schema = propsOf(tool)[key];
  if (!schema || typeof schema !== "object") return false;
  const record = schema as Record<string, unknown>;
  const description = typeof record.description === "string" ? record.description : "";
  if (/ratio|normalized|percent|0\s*-\s*1|0\.\.|fraction/i.test(description)) return true;
  return typeof record.maximum === "number" && record.maximum <= 1;
}

export function coordValue(tool: PhoneTool, key: string, pixel: number, size: number): number {
  if (!key) return Math.round(pixel);
  if (usesRatio(tool, key) && size > 0) return Math.round((pixel / size) * 1000) / 1000;
  return Math.round(pixel);
}

export function logPhoneTools(tools: PhoneTool[], shapes: Array<Record<string, unknown>>): void {
  console.log(
    JSON.stringify({
      event: "phone_tools",
      names: tools.map((tool) => tool.name),
      shapes,
    }),
  );
}
