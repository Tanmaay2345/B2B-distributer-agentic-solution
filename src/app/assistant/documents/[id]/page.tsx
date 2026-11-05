"use client";

import { use } from "react";
import { DocumentWorkspace } from "@/components/document-workspace";

/** The voice-first workspace (D-075, D-078): the assistant beside one document's retailer tables, listening on open. */
export default function ConversationPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  return <DocumentWorkspace key={id} id={id} mode="conversation" autoListen />;
}
