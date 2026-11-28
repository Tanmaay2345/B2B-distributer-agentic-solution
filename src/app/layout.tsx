import type { Metadata } from "next";
import { Lexend } from "next/font/google";
import { Sidebar } from "@/components/sidebar";
import { Suspense } from "react";
import { SessionBadge } from "@/components/session-badge";
import { AgentCursorLayer } from "@/components/agent-cursor-layer";
import "./globals.css";

/** [Figma] Lexend Regular/Medium/SemiBold; self-hosted by next/font at build time. */
const lexend = Lexend({ subsets: ["latin"], weight: ["400", "500", "600"], variable: "--font-lexend", display: "swap" });

export const metadata: Metadata = {
  title: "Distributor Workspace",
  description: "Turn salesperson paper records into reviewed order-entry drafts.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={lexend.variable}>
      <body>
        <div className="shell">
          <Sidebar />
          <main className="main">{children}</main>
        </div>
        <AgentCursorLayer />
        <Suspense fallback={null}>
          <SessionBadge />
        </Suspense>
      </body>
    </html>
  );
}
