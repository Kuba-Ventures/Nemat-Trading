import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "path";

// Vercel runs api/admin-proxy.ts in production. This runs the same file for `pnpm dev`.
const adminProxy: Plugin = {
  name: "admin-proxy",
  configureServer(server) {
    server.middlewares.use("/api/admin-proxy", async (req, res) => {
      const { forward } = await server.ssrLoadModule("/api/admin-proxy.ts");
      const body: Buffer[] = [];
      for await (const chunk of req) body.push(chunk);
      const answer: Response = await forward(new Request(`http://localhost${req.originalUrl}`, {
        method: req.method,
        headers: new Headers(Object.entries(req.headers).map(([name, value]) => [name, String(value)])),
        body: req.method === "GET" ? undefined : Buffer.concat(body),
      }));
      res.statusCode = answer.status;
      answer.headers.forEach((value, name) => name !== "set-cookie" && res.setHeader(name, value));
      res.setHeader("set-cookie", answer.headers.getSetCookie());
      res.end(Buffer.from(await answer.arrayBuffer()));
    });
  },
};

export default defineConfig({
  plugins: [react(), tailwindcss(), adminProxy],
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "src"),
      "@assets": path.resolve(import.meta.dirname, "..", "..", "attached_assets"),
    },
    dedupe: ["react", "react-dom"],
  },
  root: path.resolve(import.meta.dirname),
  build: {
    outDir: path.resolve(import.meta.dirname, "dist/public"),
    emptyOutDir: true,
  },
  server: {
    port: Number(process.env.PORT ?? 5173),
    host: "0.0.0.0",
  },
});
