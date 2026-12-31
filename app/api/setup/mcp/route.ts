export const dynamic = "force-dynamic";

export async function GET() {
  return Response.json({ error: "not found" }, { status: 404 });
}

export async function POST() {
  return Response.json({ error: "not found" }, { status: 404 });
}
