import { cp, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import sirv from "sirv";
import serverJson from "@transitopia/config/server/server.json" with { type: "json" };

/** Pipeline output (packages/data/src/paths.ts): tiles, basemap assets and transit data. */
const VAR_PUBLIC = fileURLToPath(new URL("../../var/public", import.meta.url));

/**
 * Development: serve var/public at /dev-data/ (with range requests, which PMTiles needs), so the
 * site reads the local basemap extract and transit data (src/config.ts).
 */
function devData(): Plugin {
  return {
    name: "transitopia-dev-data",
    apply: "serve",
    configureServer(server) {
      const serve = sirv(VAR_PUBLIC, { dev: true, etag: true });
      server.middlewares.use("/dev-data", (req, res, next) =>
        serve(req, res, next),
      );
    },
  };
}

/** Production: the basemap fonts and sprites ship with the site, at /basemap-assets/. */
function basemapAssets(): Plugin {
  let outDir = "dist";
  return {
    name: "transitopia-basemap-assets",
    apply: "build",
    configResolved(config) {
      outDir = config.build.outDir;
    },
    async closeBundle() {
      const src = `${VAR_PUBLIC}/basemap-assets`;
      await stat(src).catch(() => {
        throw new Error(
          `${src} is missing: run "npm run tiles -- --assets-only" first.`,
        );
      });
      await cp(src, `${outDir}/basemap-assets`, { recursive: true });
    },
  };
}

/** Cloudflare Web Analytics (cookieless; apps/web/README.md#analytics), when a site token is configured. */
function analytics(token: string | undefined): Plugin {
  return {
    name: "transitopia-analytics",
    transformIndexHtml() {
      if (!token) return [];
      return [
        {
          tag: "script",
          attrs: {
            defer: true,
            src: "https://static.cloudflareinsights.com/beacon.min.js",
            "data-cf-beacon": JSON.stringify({ token }),
          },
          injectTo: "body",
        },
      ];
    },
  };
}

/**
 * Production: /version.json names the build, which open pages poll to reload onto a new deploy
 * (src/update.ts, apps/web/README.md#updates). The id is the commit on Cloudflare Pages, else the
 * build time.
 */
function buildVersion(build: string): Plugin {
  return {
    name: "transitopia-build-version",
    apply: "build",
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "version.json",
        source: `${JSON.stringify({ build })}\n`,
      });
    },
  };
}

// https://vitejs.dev/config/
// The site's own URL (canonical links, share previews in index.html's %VITE_SITE_URL%): another
// deployment sets VITE_SITE_URL in its build environment.
process.env.VITE_SITE_URL ??= "https://www.transitopia.org";

export default defineConfig(({ command, mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  // Development uses the local server (npm run server) unless told otherwise (src/config.ts).
  if (command === "serve" && env.VITE_TRANSIT_API === undefined)
    process.env.VITE_TRANSIT_API = `http://localhost:${serverJson.port}/`;
  const build =
    command === "build" ?
      (process.env.CF_PAGES_COMMIT_SHA ?? new Date().toISOString())
    : undefined;
  if (build) process.env.VITE_BUILD_ID = build;
  return {
    plugins: [
      react(),
      tailwindcss(),
      devData(),
      basemapAssets(),
      analytics(env.CF_WEB_ANALYTICS_TOKEN),
      ...(build ? [buildVersion(build)] : []),
    ],
    server: { port: 5173 },
    // MapLibre GL starts its worker with {type: "module"}, so it has to be built as an ES module.
    worker: { format: "es" },
    // MapLibre alone is ~1 MB minified (a lazy chunk of its own); the transit engine is another.
    build: { sourcemap: true, chunkSizeWarningLimit: 1500 },
  };
});
