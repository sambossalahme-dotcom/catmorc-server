export const dynamic = "force-dynamic";

export async function GET() {
  return Response.json({ status: "ok" }, { headers: { "cache-control": "no-store" } });
}

export async function OPTIONS() {
  return new Response(null, {
    status: 204,
    headers: {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, OPTIONS",
      "access-control-allow-headers": "Content-Type",
    },
  });
}
