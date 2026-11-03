import { redirect } from "next/navigation";
import { RETAILERS_OVERVIEW_HREF } from "@/components/opening";

/** The document list is part of the Retailers overview now (D-073); /documents?filter=… keeps working. */
export default async function OldDocumentsAddress({ searchParams }: { searchParams: Promise<{ filter?: string }> }) {
  const { filter } = await searchParams;
  redirect(filter ? `${RETAILERS_OVERVIEW_HREF}&filter=${encodeURIComponent(filter)}` : RETAILERS_OVERVIEW_HREF);
}
