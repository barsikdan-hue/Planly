import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // All current Next Image assets are static/direct; disable the unused
  // server optimizer before it can decode a request-supplied image.
  images: { unoptimized: true },
};

export default nextConfig;
