/** @type {import('next').NextConfig} */
export default {
  // The Gateway sends /app to this service unchanged (infra/k8s/platform/gateway/routes.yaml).
  basePath: "/app",
  // A self-contained server.js with only the files it needs, for the container image (Dockerfile).
  output: "standalone",
  // This folder is its own project: trace from here, not from the repository root.
  outputFileTracingRoot: import.meta.dirname,
  poweredByHeader: false,
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "same-origin" },
        ],
      },
    ];
  },
};
