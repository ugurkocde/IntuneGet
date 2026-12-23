const { withGTConfig } = require("gt-next/config");

// Vercel can expose development-only translation credentials to every
// environment. Never let those credentials reach a production Next.js build.
if (process.env.NODE_ENV === "production") {
  delete process.env.GT_DEV_API_KEY;
  delete process.env.NEXT_PUBLIC_GT_DEV_API_KEY;
}

/** @type {import('next').NextConfig} */
const nextConfig = {
  output: "standalone",
  // Keep flight headers visible so the proxy can reject malformed router state.
  skipProxyUrlNormalize: true,
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "intuneget.com",
      },
      {
        protocol: "https",
        hostname: "store-images.s-microsoft.com",
      },
      {
        protocol: "https",
        hostname: "store-images.microsoft.com",
      },
    ],
    formats: ["image/avif", "image/webp"],
    // Next 16 rejects Image quality values missing from this list with a 400
    // in production; AppIcon renders icons at quality 90.
    qualities: [75, 90],
  },
  async redirects() {
    return [
      {
        // The changelog page was retired; the header bell's panel opens from this hash.
        source: "/changelog",
        destination: "/#changelog",
        permanent: true,
      },
    ];
  },
  async headers() {
    return [
      {
        // Cache app icons for 1 year (immutable assets)
        source: "/icons/:path*",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=31536000, immutable",
          },
        ],
      },
      {
        // Self-hosted fonts; rename the files if they are ever re-subset.
        source: "/fonts/:path*",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=31536000, immutable",
          },
        ],
      },
    ];
  },
};

module.exports = withGTConfig(nextConfig);
