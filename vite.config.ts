import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'

export default defineConfig({
  base: './',
  plugins: [react(), VitePWA({
    registerType: 'prompt',
    injectRegister: false,
    workbox: { skipWaiting: false, clientsClaim: true },
    manifest: {
      name: 'SCANEX - Smart Scanning & Delivery Verification System',
      short_name: 'SCANEX',
      description: 'Scan Smart. Deliver Right.',
      theme_color: '#0f172a', background_color: '#0f172a',
      display: 'standalone', orientation: 'portrait', start_url: './', scope: './',
      icons: [
        { src: 'pwa-192x192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: 'pwa-512x512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: 'maskable-icon-512x512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ],
    },
  })],
})
