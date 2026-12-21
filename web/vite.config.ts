import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
export default defineConfig({ publicDir: process.env.VITE_PREVIEW ? "preview-public" : false, plugins: [react()], server: { port: 5173, fs: { allow: [".."] }, proxy: { "/api": process.env.API_URL ?? "http://127.0.0.1:4000" } }, build: { assetsInlineLimit: 0 } });
