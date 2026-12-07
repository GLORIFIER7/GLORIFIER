import { createServer } from 'node:http';

const port = Number(process.env.DATABRICKS_APP_PORT ?? process.env.PORT ?? '8000');
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('Invalid app port');
}

const evidence = {
  scope: 'Non-commercial release evidence preview',
  limits: 'Links only. No deployment, runtime acceptance, or federation claims.',
  repository: 'https://github.com/GLORIFIER7/GLORIFIER',
  workflowRuns: 'https://github.com/GLORIFIER7/GLORIFIER/actions',
  interoperability: 'https://github.com/GLORIFIER7/GLORIFIER/issues/471',
  digitalMe: 'https://github.com/GLORIFIER7/GLORIFIER/issues/1034',
};

createServer((req, res) => {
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
}).listen(port, '0.0.0.0', () => process.stdout.write('Release evidence preview ready\n'));
