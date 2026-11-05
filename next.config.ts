import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Uploaded documents are served only through authenticated-later API routes,
  // never from /public (see DESIGN.md D-012).
  poweredByHeader: false,
  // Design icons never change within a day; revalidating them on every page view is wasted round trips.
  async headers() {
    return [{ source: "/figma/:path*", headers: [{ key: "Cache-Control", value: "public, max-age=86400" }] }];
  },
};

export default nextConfig;
