import type { Metadata } from "next";
import Link from "next/link";
import "./globals.css";

export const metadata: Metadata = {
  title: "Sales Document Entry",
  description: "Turn salesperson paper records into reviewed order-entry drafts.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <header className="app-header">
          <Link href="/">Sales Document Entry</Link>
          <span className="sub">Workflow 1 · drafts only, not yet connected to Diamond</span>
        </header>
        <main>{children}</main>
      </body>
    </html>
  );
}
