import type { NextRequest } from "next/server";
import { connectDb } from "@/lib/db";
import { requireToken } from "@/lib/token-auth";
import { apiError, apiJson } from "@/lib/api";
import { handleMcpPost } from "@/lib/mcp-server";
import { withApiErrors } from "@/lib/api-errors";

export const POST = withApiErrors("api/mcp", async function POST(req: NextRequest) {
  await connectDb();
  const token = await requireToken(req);
  if (!token) return apiError(401, "UNAUTHORIZED", "A valid Postdrop API key is required");
  return handleMcpPost(req, token.userId);
});

export async function GET() {
  return apiJson(405, {
    error: { code: "METHOD_NOT_ALLOWED", message: "GET is not supported in stateless mode" },
  });
}

export async function DELETE() {
  return apiJson(405, {
    error: { code: "METHOD_NOT_ALLOWED", message: "DELETE is not supported in stateless mode" },
  });
}
