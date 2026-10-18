import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Uploaded documents are served only through authenticated-later API routes,
  // never from /public (see DESIGN.md D-012).
  poweredByHeader: false,
};

export default nextConfig;
