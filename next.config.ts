import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Uploaded documents are served only through authenticated-later API routes,
  // never from /public (see DESIGN.md D-012).
  poweredByHeader: false,
  // D-163: the offline PDF reader runs pdf.js on the server; bundled, pdf.js cannot load its worker file, so it is
  // loaded from node_modules at runtime instead.
  serverExternalPackages: ["pdfjs-dist", "@modelcontextprotocol/sdk"],
  // Design icons never change within a day; revalidating them on every page view is wasted round trips.
  async headers() {
    return [{ source: "/figma/:path*", headers: [{ key: "Cache-Control", value: "public, max-age=86400" }] }];
  },
};

export default nextConfig;
