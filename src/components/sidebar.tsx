"use client";

import Link, { useLinkStatus } from "next/link";
import { DOCUMENTS_HREF, RETAILERS_HREF, UPLOAD_HREF } from "./opening";
import { usePathname } from "next/navigation";

/** Sidebar navigation [Figma 442:4]. Icons are the design's own assets, exported to /public/figma. */
const ITEMS: { label: string; icon: string; href?: string; match?: (path: string) => boolean; unavailable?: string }[] = [
  // D-074: Retailers shows the extracted retailer-wise tables; Upload Doc only uploads; Documents lists every upload;
  // Order keeps the draft orders (D-062).
  { label: "Retailers", icon: "/figma/shop.png", href: RETAILERS_HREF, match: (p) => p.startsWith(RETAILERS_HREF) || p.startsWith("/records/") || p.startsWith("/batches/") },
  { label: "Upload Doc", icon: "/figma/document.png", href: UPLOAD_HREF, match: (p) => p === "/" },
  { label: "Voice Assistant", icon: "/figma/micro.png", href: "/assistant", match: (p) => p.startsWith("/assistant") },
  { label: "Documents", icon: "/figma/folder.png", href: DOCUMENTS_HREF, match: (p) => p.startsWith(DOCUMENTS_HREF) || p === "/records" },
  { label: "Order", icon: "/figma/purchase-order.png", href: "/orders", match: (p) => p.startsWith("/orders") },
  { label: "Connect Claude", icon: "/figma/document.png", href: "/connect", match: (p) => p.startsWith("/connect") },
];

/** Shows on the link itself the moment it is clicked, for as long as the screen is really on its way (D-087). */
function Pending() {
  const { pending } = useLinkStatus();
  return pending ? <span className="spinner nav-pending" role="status" aria-label="Opening" /> : null;
}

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
                <Pending />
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
