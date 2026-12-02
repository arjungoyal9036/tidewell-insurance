import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// In development the browser talks only to Vite; API, auth and the identity login page are proxied to the gateway.
const gateway = process.env.GATEWAY_URL ?? "http://localhost:8080";
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: { "/api": gateway, "/auth": gateway, "/oidc": gateway },
  },
});
