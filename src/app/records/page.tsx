import { redirect } from "next/navigation";
import { RETAILERS_OVERVIEW_HREF } from "@/components/opening";

/** Records (D-072) moved into Retailers (D-073); /records?filter=… keeps working. */
export default async function OldRecordsAddress({ searchParams }: { searchParams: Promise<{ filter?: string }> }) {
  const { filter } = await searchParams;
  redirect(filter ? `${RETAILERS_OVERVIEW_HREF}&filter=${encodeURIComponent(filter)}` : RETAILERS_OVERVIEW_HREF);
}
