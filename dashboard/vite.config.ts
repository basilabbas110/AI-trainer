import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// VITE_BASE: sub-path the site is served from (GitHub Pages: /AI-trainer/). Local dev: /
export default defineConfig({ base: process.env.VITE_BASE || '/', plugins: [react()], server: { port: 5173 } });
