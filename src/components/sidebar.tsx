"use client";

import Link from "next/link";
import { UPLOAD_HREF } from "./opening";
import { usePathname } from "next/navigation";

/** Sidebar navigation [Figma 442:4]. Icons are the design's own assets, exported to /public/figma. */
const ITEMS: { label: string; icon: string; href?: string; match?: (path: string) => boolean; unavailable?: string }[] = [
  // The review screen is drawn with "Upload Doc" selected (442:2), so it belongs to this item.
  { label: "Upload Doc", icon: "/figma/document.png", href: UPLOAD_HREF, match: (p) => p === "/" || p.startsWith("/batches/") },
  { label: "Documents", icon: "/figma/folder.png", href: "/documents", match: (p) => p.startsWith("/documents") },
  // D-062: draft orders, retailers named in the documents, and the assistant.
  { label: "Order", icon: "/figma/purchase-order.png", href: "/orders", match: (p) => p.startsWith("/orders") },
  { label: "Retailers", icon: "/figma/shop.png", href: "/retailers", match: (p) => p.startsWith("/retailers") },
  { label: "Voice Assistant", icon: "/figma/micro.png", href: "/assistant", match: (p) => p.startsWith("/assistant") },
];

export function Sidebar() {
  const path = usePathname() ?? "/";
  return (
    <nav className="sidebar" aria-label="Main">
      <Link href="/" className="brand">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/figma/small-business.png" alt="" width={24} height={24} />
        {/* Spelled as drawn in Figma 442:2 (D-061). */}
        Distributer Workspace
      </Link>
      <ul className="nav">
        {ITEMS.map((item) => (
          <li key={item.label}>
            {item.href ? (
              <Link href={item.href} className="nav-item" aria-current={item.match?.(path) ? "page" : undefined}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={item.icon} alt="" width={24} height={24} />
                {item.label}
              </Link>
            ) : (
              <span className="nav-item" aria-disabled="true" title={item.unavailable}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={item.icon} alt="" width={24} height={24} />
                {item.label}
                <span className="visually-hidden"> (not available yet)</span>
              </span>
            )}
          </li>
        ))}
      </ul>
    </nav>
  );
}
