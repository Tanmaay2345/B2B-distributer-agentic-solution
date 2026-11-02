"use client";

import Link from "next/link";
import { UPLOAD_HREF } from "./opening";
import { usePathname } from "next/navigation";

/** Sidebar navigation [Figma 442:4]. Icons are the design's own assets, exported to /public/figma. */
const ITEMS: { label: string; icon: string; href?: string; match?: (path: string) => boolean; unavailable?: string }[] = [
  // The review screen is drawn with "Upload Doc" selected (442:2), so it belongs to this item.
  { label: "Upload Doc", icon: "/figma/document.png", href: UPLOAD_HREF, match: (p) => p === "/" || p.startsWith("/batches/") },
  { label: "Documents", icon: "/figma/folder.png", href: "/documents", match: (p) => p.startsWith("/documents") || p.startsWith("/orders/") },
  // No backend yet (no order list endpoint, no retailer master data, voice disabled) — shown, not usable.
  { label: "Order", icon: "/figma/purchase-order.png", unavailable: "Not available yet: there is no order list on the server. Draft orders open from their document's page." },
  { label: "Retailers", icon: "/figma/shop.png", unavailable: "Not available yet: no retailer master data exists on the server." },
  { label: "Voice Assistant", icon: "/figma/micro.png", unavailable: "Not available yet: the voice screens are not built and no paid speech provider is approved. Type instructions on the review page instead." },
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
