import { getService } from "@/server/container";
import { handle } from "@/server/http";

/** Streams the private original document. Never cached or served from /public. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    const { bytes, mimeType } = await getService().document(id);
    return new Response(Buffer.from(bytes), {
      headers: {
        "Content-Type": mimeType,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Disposition": "inline",
      },
    });
  } catch (error) {
    return handle(() => Promise.reject(error));
  }
}
