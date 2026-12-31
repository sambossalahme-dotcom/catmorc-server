export function statusOf(error: unknown, fallback = 500): number {
  if (error && typeof error === "object" && "status" in error) {
    const n = Number((error as { status?: unknown }).status);
    if (Number.isFinite(n) && n >= 400 && n < 600) return n;
  }
  return fallback;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return "bridge error";
}

export async function readMultipart(request: Request): Promise<FormData> {
  try {
    return await request.formData();
  } catch {
    throw Object.assign(new Error("expected multipart/form-data"), { status: 400 });
  }
}

export async function fileToBuffer(file: FormDataEntryValue | null, label: string): Promise<Buffer> {
  if (!file || typeof file === "string") {
    throw Object.assign(new Error(`${label} file required`), { status: 400 });
  }
  const ab = await file.arrayBuffer();
  return Buffer.from(ab);
}

export function formText(form: FormData, key: string, fallback = ""): string {
  const value = form.get(key);
  return typeof value === "string" ? value : fallback;
}
