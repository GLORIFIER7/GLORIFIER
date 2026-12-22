import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import {defineConfig, type Plugin} from 'vite';
import {readFile, writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';

// Files in public/ are copied verbatim by Vite. Adapt only the QR demo's
// two local asset references in the project-site output, not its source.
function menuDemoProjectBase(): Plugin {
  let projectIndex: string | undefined;
  return {
    name: 'menu-demo-project-base',
    apply: 'build',
    configResolved(config) {
      if (config.base === '/GLORIFIER/') {
        projectIndex = resolve(config.root, config.build.outDir, 'menus/demo/index.html');
      }
    },
    async writeBundle() {
      if (!projectIndex) return;
      const before = await readFile(projectIndex, 'utf8');
      let after = before;
      for (const asset of ['menu.css', 'menu.js']) {
        const root = `"/menus/demo/${asset}"`;
        const project = `"/GLORIFIER/menus/demo/${asset}"`;
        const rootCount = after.split(root).length - 1;
        const projectCount = after.split(project).length - 1;
        if (rootCount === 1 && projectCount === 0) {
          after = after.replace(root, project);
        } else if (rootCount !== 0 || projectCount !== 1) {
          throw new Error(`QR demo asset reference is ambiguous or missing: ${asset}`);
        }
      }
      if (after !== before) await writeFile(projectIndex, after, 'utf8');
    },
  };
}

export default defineConfig(() => {
  const githubPagesBuild = process.env.GITHUB_PAGES_BUILD === 'true';

  return {
    // Railway and Cloudflare serve GLORIFIER from the domain root.
    // GitHub Pages project-site builds opt in to this repository's subpath.
    base: process.env.CAPACITOR_BUILD === 'true'
      ? './'
      : process.env.CLOUDFLARE_BUILD === 'true'
        ? '/'
        : githubPagesBuild
          ? '/GLORIFIER/'
          : '/',
    plugins: [react(), tailwindcss(), menuDemoProjectBase()],
    resolve: {
      alias: {
        '@': import.meta.dirname,
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
