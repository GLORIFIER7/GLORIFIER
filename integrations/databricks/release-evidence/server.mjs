import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

export function getListenOptions(env = process.env) {
  const managedPort = env.DATABRICKS_APP_PORT;
  const port = Number(managedPort ?? env.PORT ?? '8000');
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid app port');
  }
  // Databricks routes managed app traffic to this port. Local runs stay on loopback.
  return { host: managedPort === undefined ? '127.0.0.1' : '0.0.0.0', port };
}

const evidence = {
  scope: 'Non-commercial release evidence preview',
  limits: 'Links only. No deployment, runtime acceptance, or federation claims.',
  repository: 'https://github.com/GLORIFIER7/GLORIFIER',
  workflowRuns: 'https://github.com/GLORIFIER7/GLORIFIER/actions',
  interoperability: 'https://github.com/GLORIFIER7/GLORIFIER/issues/471',
  digitalMe: 'https://github.com/GLORIFIER7/GLORIFIER/issues/1034',
};

export function createPreviewServer() {
  return createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'GET') {
      res.statusCode = 405;
      res.setHeader('Allow', 'GET');
      res.end(JSON.stringify({ error: 'method_not_allowed' }));
      return;
    }
    if (req.url === '/healthz') {
      res.end(JSON.stringify({ status: 'ok', scope: 'release-evidence-preview' }));
    } else if (req.url === '/') {
      res.end(JSON.stringify(evidence));
    } else {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'not_found' }));
    }
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  createPreviewServer().listen(getListenOptions(), () => process.stdout.write('Release evidence preview ready\n'));
} else if (process.env.PORT !== undefined) {
  // The Compute runtime boots services through its own bootstrap harness, so
  // argv[1] never names this file; start whenever the platform exports a port.
  createPreviewServer().listen(getListenOptions(), () => process.stdout.write('Release evidence preview ready\n'));
}
