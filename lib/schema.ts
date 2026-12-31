const ALLOWED = new Set([
  "type",
  "format",
  "description",
  "nullable",
  "enum",
  "items",
  "properties",
  "required",
  "minItems",
  "maxItems",
  "minimum",
  "maximum",
  "minLength",
  "maxLength",
  "pattern",
  "anyOf",
  "title",
  "default",
  "example",
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

export function sanitizeSchema(input: unknown, depth = 0): Record<string, unknown> {
  if (depth > 12) return { type: "string" };
  const source = asRecord(input) ?? {};
  const out: Record<string, unknown> = {};

  if (Array.isArray(source.type)) {
    const types = source.type.filter((item) => item !== "null");
    out.type = typeof types[0] === "string" ? types[0] : "string";
    if (source.type.includes("null")) out.nullable = true;
  } else if (typeof source.type === "string") {
    out.type = source.type;
  }

  for (const key of ALLOWED) {
    if (key === "type" || !(key in source)) continue;
    const value = source[key];
    if (key === "properties") {
      const props = asRecord(value);
      if (!props) continue;
      const next: Record<string, unknown> = {};
      for (const [name, schema] of Object.entries(props)) {
        next[name] = sanitizeSchema(schema, depth + 1);
      }
      out.properties = next;
      continue;
    }
    if (key === "items") {
      out.items = sanitizeSchema(value, depth + 1);
      continue;
    }
    if (key === "anyOf" && Array.isArray(value)) {
      out.anyOf = value.slice(0, 8).map((item) => sanitizeSchema(item, depth + 1));
      continue;
    }
    if (key === "required" && Array.isArray(value)) {
      out.required = value.filter((item) => typeof item === "string").slice(0, 64);
      continue;
    }
    if (key === "enum" && Array.isArray(value)) {
      out.enum = value.slice(0, 64);
      continue;
    }
    out[key] = value;
  }

  if (!out.type && out.properties) out.type = "object";
  if (!out.type && out.items) out.type = "array";
  if (!out.type) out.type = "string";
  return out;
}

export function sanitizeTools(tools: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(tools)) return [];
  const declarations: Array<Record<string, unknown>> = [];
  for (const tool of tools.slice(0, 64)) {
    const record = asRecord(tool);
    if (!record) continue;
    const fn = asRecord(record.function) ?? record;
    const name = typeof fn.name === "string" ? fn.name.trim() : "";
    if (!/^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$/.test(name)) continue;
    const declaration: Record<string, unknown> = { name };
    if (typeof fn.description === "string" && fn.description.trim() !== "") {
      declaration.description = fn.description.slice(0, 1024);
    }
    const params = fn.parameters ?? fn.parametersJsonSchema;
    declaration.parameters = sanitizeSchema(
      params ?? { type: "object", properties: {} },
    );
    declarations.push(declaration);
  }
  return declarations;
}

export function toolConfig(toolChoice: unknown): Record<string, unknown> | undefined {
  if (toolChoice == null || toolChoice === "auto") {
    return { functionCallingConfig: { mode: "AUTO" } };
  }
  if (toolChoice === "none") {
    return { functionCallingConfig: { mode: "NONE" } };
  }
  if (toolChoice === "required") {
    return { functionCallingConfig: { mode: "ANY" } };
  }
  const record = asRecord(toolChoice);
  const fn = record ? asRecord(record.function) : null;
  const name = fn && typeof fn.name === "string" ? fn.name : "";
  if (name) {
    return { functionCallingConfig: { mode: "ANY", allowedFunctionNames: [name] } };
  }
  return { functionCallingConfig: { mode: "AUTO" } };
}
