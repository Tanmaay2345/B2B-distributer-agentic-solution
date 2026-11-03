import { redirect } from "next/navigation";
import { recordHref } from "@/components/opening";

/** The document workspace moved to Records (D-072); old links (/batches/:id?…) keep working. */
export default async function OldDocumentAddress({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { id } = await params;
  const query = new URLSearchParams();
  for (const [k, v] of Object.entries(await searchParams)) for (const one of Array.isArray(v) ? v : v === undefined ? [] : [v]) query.append(k, one);
  const qs = query.toString();
  redirect(`${recordHref(id)}${qs ? `?${qs}` : ""}`);
}
