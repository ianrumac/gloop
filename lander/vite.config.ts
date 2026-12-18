import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

export default defineConfig({
  plugins: [react()],
  build: {
    rollupOptions: {
      // The landing page and the full live log (/log/).
      input: {
        main: path.resolve(__dirname, 'index.html'),
        log: path.resolve(__dirname, 'log/index.html'),
      },
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
});
