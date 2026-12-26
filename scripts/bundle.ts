import { build } from 'esbuild';

await build({
  entryPoints: ['server/vercel.ts'], outfile: 'api/_bundle.js', bundle: true, platform: 'node', format: 'esm', target: 'node24',
  packages: 'external', logLevel: 'info',
});
