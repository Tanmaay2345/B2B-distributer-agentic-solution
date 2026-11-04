"use client";

import { use } from "react";
import { DocumentWorkspace } from "@/components/document-workspace";

/** The conversational workspace (D-075): the assistant beside one document's retailer tables. */
export default function ConversationPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  return <DocumentWorkspace key={id} id={id} mode="conversation" />;
}
