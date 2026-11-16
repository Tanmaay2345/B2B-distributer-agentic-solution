"use client";

import { use } from "react";
import { DocumentWorkspace } from "@/components/document-workspace";

/** Any one document's retailer-wise tables, opened from Documents (D-074). */
export default function DocumentPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ integrate?: string; job?: string; existing?: string }> }) {
  const { id } = use(params);
  const { integrate, job, existing } = use(searchParams);
  return (
    <DocumentWorkspace
      key={id}
      id={id}
      integrating={integrate === "1"}
      jobId={typeof job === "string" && job ? job : null}
      existing={existing === "duplicate" || existing === "lost_answer" ? existing : null}
    />
  );
}
