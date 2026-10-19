import { errorResponse } from "@/server/http";
import { scoped, type Params } from "@/server/route";

/** Streams the private original document. Never cached or served from /public. */
export async function GET(request: Request, { params }: Params<"id">) {
  const { id } = await params;
  try {
    const { bytes, mimeType } = await scoped(request).document(id);
    return new Response(Buffer.from(bytes), {
      headers: { "Content-Type": mimeType, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "Content-Disposition": "inline" },
    });
  } catch (error) {
    return errorResponse(error);
  }
}
