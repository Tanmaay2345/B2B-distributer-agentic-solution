"use client";

import { use } from "react";
import { DocumentWorkspace } from "@/components/document-workspace";

/** Any one document's retailer-wise tables, opened from Documents (D-074). */
export default function DocumentPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  return <DocumentWorkspace key={id} id={id} />;
}
