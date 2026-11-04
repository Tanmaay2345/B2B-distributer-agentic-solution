import { redirect } from "next/navigation";
import { DOCUMENTS_HREF } from "@/components/opening";

/** Records (D-072) is the Documents page now (D-074); /records?filter=… keeps working. */
export default async function OldRecordsAddress({ searchParams }: { searchParams: Promise<{ filter?: string }> }) {
  const { filter } = await searchParams;
  redirect(filter ? `${DOCUMENTS_HREF}?filter=${encodeURIComponent(filter)}` : DOCUMENTS_HREF);
}
