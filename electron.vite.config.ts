import { resolve } from 'path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import vue from '@vitejs/plugin-vue'
// // If you need dotenv, make sure it's installed
// import fs from 'fs'
// import dotenv from 'dotenv'

// // Load environment variables from .env file
// const env = dotenv.config().parsed || {}

export default defineConfig({
  main: {
    // Games are files like any others, but Electron's own fs opens the .asar
    // archives some carry (the ones made with Electron) as if they were
    // folders, and those games could not be installed. original-fs doesn't.
    build: { rollupOptions: { output: { paths: { fs: 'original-fs' } } } },
    // extract-zip goes in the bundle so that it uses original-fs too.
    plugins: [externalizeDepsPlugin({ exclude: ['extract-zip'] })]
  },
  preload: {
    plugins: [externalizeDepsPlugin()]
  },
  renderer: {
    resolve: {
      alias: {
        '@': resolve('src/renderer/src')
      }
    },
    plugins: [vue()],
    build: {
      rollupOptions: {
        // Second page: the achievement notice window (toast.html)
        input: {
          index: resolve('src/renderer/index.html'),
          toast: resolve('src/renderer/toast.html')
        },
        output: {
          manualChunks: {
            vendor: ['vue', 'vue-router', 'pinia'],
          }
        }
      }
    },
    // Fix for the base URL in production
    base: './'
  }
})
