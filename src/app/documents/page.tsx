import { redirect } from "next/navigation";
import { RECORDS_HREF } from "@/components/opening";

/** The document list is the Records overview now (D-072); /documents?filter=… keeps working. */
export default async function OldDocumentsAddress({ searchParams }: { searchParams: Promise<{ filter?: string }> }) {
  const { filter } = await searchParams;
  redirect(filter ? `${RECORDS_HREF}?filter=${encodeURIComponent(filter)}` : RECORDS_HREF);
}
