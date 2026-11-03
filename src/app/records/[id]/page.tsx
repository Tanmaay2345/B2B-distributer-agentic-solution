import { redirect } from "next/navigation";
import { documentHref } from "@/components/opening";

/** A document opened from Records (D-072) is now in Retailers (D-073); the query (e.g. ?assistant=1) is kept. */
export default async function OldRecordAddress({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { id } = await params;
  const query = new URLSearchParams();
  for (const [k, v] of Object.entries(await searchParams)) for (const one of Array.isArray(v) ? v : v === undefined ? [] : [v]) query.append(k, one);
  const qs = query.toString();
  redirect(`${documentHref(id)}${qs ? `?${qs}` : ""}`);
}
