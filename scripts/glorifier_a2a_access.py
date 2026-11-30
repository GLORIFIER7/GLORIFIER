"""Opt-in transport-only authentication for pinned upstream A2A TCK.

No upstream requirements or test assertions are modified. This adapter is
limited to synchronous HTTPX and the exact GLORIFIER staging origin.
"""
import os
import re
import httpx

HOST = 'glorifier-a2a-staging.glorifier.workers.dev'
ORIGIN = 'https://' + HOST
RPC = '/api/a2a/v1'
ARTIFACT_PATH = re.compile(
    rb'/api/a2a/v1/artifacts/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
)
_original_send = None


def credentials(token, client_id, client_secret):
    if not re.fullmatch(r'[A-Za-z0-9_-]{43,128}', token or ''):
        raise ValueError('Missing or invalid staging bearer credential')
    if not all(re.fullmatch(r'[A-Za-z0-9_.-]{1,256}', v or '') for v in (client_id, client_secret)):
        raise ValueError('Missing or invalid staging Access service credential')
    return {'CF-Access-Client-Id': client_id, 'CF-Access-Client-Secret': client_secret}


def install(token, client_id, client_secret):
    global _original_send
    edge = credentials(token, client_id, client_secret)
    if _original_send is not None:
        raise RuntimeError('Staging adapter is already installed')
    original = httpx.Client.send
    def send(self, request, *args, **kwargs):
        url = request.url
        if url.host != HOST:
            return original(self, request, *args, **kwargs)
        if url.scheme != 'https' or url.port not in (None, 443) or url.userinfo:
            raise ValueError('Refusing credentials for noncanonical staging origin')
        # The pinned upstream JsonRpcClient calls post("/") with the
        # advertised endpoint as base_url. HTTPX appends a trailing slash.
        # Canonicalize only this specific relative RPC-client request.
        if (request.method == 'POST' and str(self.base_url) == ORIGIN + RPC + '/'
                and url.path == RPC + '/' and not url.query and not url.fragment):
            request.url = url.copy_with(path=RPC)
            url = request.url
        values = dict(edge)
        artifact_download = (request.method in ('GET', 'HEAD')
                             and not url.query and not url.fragment
                             and ARTIFACT_PATH.fullmatch(url.raw_path) is not None)
        if (url.path == RPC or artifact_download) and 'authorization' not in request.headers:
            values['Authorization'] = 'Bearer ' + token
        # Preserve explicit negative Authorization values. Edge credentials are
        # controlled by the fixture and never accepted from arbitrary tests.
        previous = {k: request.headers.get_list(k) for k in values}
        try:
            for k, v in values.items():
                request.headers[k] = v
            kwargs['follow_redirects'] = False
            return original(self, request, *args, **kwargs)
        finally:
            for k, old in previous.items():
                if k in request.headers:
                    del request.headers[k]
                for value in old:
                    request.headers[k] = value
    _original_send = original
    httpx.Client.send = send


def uninstall():
    global _original_send
    if _original_send is not None:
        httpx.Client.send = _original_send
        _original_send = None


def pytest_configure(config):
    if os.environ.get('GLORIFIER_TCK_ADAPTER_ENABLED') != 'true':
        raise RuntimeError('Staging transport adapter requires explicit opt-in')
    if os.environ.get('SUT_HOST') != ORIGIN:
        raise RuntimeError('Staging transport adapter requires exact staging origin')
    install(os.environ.get('A2A_AUTH_TOKEN'), os.environ.get('CF_ACCESS_CLIENT_ID'), os.environ.get('CF_ACCESS_CLIENT_SECRET'))


def pytest_unconfigure(config):
    uninstall()
