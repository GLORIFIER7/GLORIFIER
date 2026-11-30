import unittest
from unittest.mock import patch
import httpx
from glorifier_a2a_access import install, uninstall, ORIGIN

class AccessTests(unittest.TestCase):
    def setUp(self):
        self.sent=[]
        def handler(request):
            self.sent.append((str(request.url), dict(request.headers)))
            if request.url.path == '/redirect':
                return httpx.Response(302, headers={'location':'https://other.invalid/'})
            return httpx.Response(200,json={'ok':True})
        self.client=httpx.Client(transport=httpx.MockTransport(handler),follow_redirects=True)
        install('a'*64,'client-id','client-secret')
    def tearDown(self):
        uninstall(); self.client.close()
    def test_discovery_only_access_headers(self):
        self.client.get(ORIGIN+'/.well-known/agent-card.json')
        h=self.sent[-1][1]; self.assertEqual(h['cf-access-client-id'],'client-id'); self.assertEqual(h['cf-access-client-secret'],'client-secret'); self.assertNotIn('authorization',h)
    def test_rpc_bearer(self):
        r=self.client.post(ORIGIN+'/api/a2a/v1',json={}); self.assertEqual(r.json(),{'ok':True}); self.assertEqual(self.sent[-1][1]['authorization'],'Bearer '+'a'*64)
    def test_explicit_invalid_bearer_preserved(self):
        self.client.post(ORIGIN+'/api/a2a/v1',headers={'Authorization':'Bearer invalid'})
        self.assertEqual(self.sent[-1][1]['authorization'],'Bearer invalid')
    def test_other_origin_not_given_credentials(self):
        self.client.get('https://other.invalid/')
        h=self.sent[-1][1]; self.assertNotIn('cf-access-client-secret',h); self.assertNotIn('authorization',h)
    def test_redirect_not_followed(self):
        r=self.client.get(ORIGIN+'/redirect'); self.assertEqual(r.status_code,302); self.assertEqual(len(self.sent),1)
    def test_insecure_target_rejected(self):
        with self.assertRaises(ValueError): self.client.get(ORIGIN.replace('https:','http:')+'/api/a2a/v1')
        self.assertEqual(self.sent,[])
    def test_secrets_removed_from_request_after_send(self):
        r=self.client.post(ORIGIN+'/api/a2a/v1'); self.assertNotIn('cf-access-client-secret',r.request.headers); self.assertNotIn('authorization',r.request.headers)
    def test_upstream_relative_slash_targets_exact_advertised_rpc(self):
        client=httpx.Client(base_url=ORIGIN+'/api/a2a/v1',transport=self.client._transport)
        try:
            client.post('/',json={})
            url,h=self.sent[-1]; self.assertEqual(url,ORIGIN+'/api/a2a/v1'); self.assertEqual(h['authorization'],'Bearer '+'a'*64)
        finally: client.close()
    def test_explicit_nonrpc_trailing_slash_not_rewritten(self):
        self.client.post(ORIGIN+'/api/a2a/v1/')
        url,h=self.sent[-1]; self.assertEqual(url,ORIGIN+'/api/a2a/v1/'); self.assertNotIn('authorization',h)
    def test_artifact_get_and_head_authenticate_and_remove_credentials(self):
        path = '/api/a2a/v1/artifacts/12345678-1234-1234-1234-123456789abc'
        for method in ('GET', 'HEAD'):
            with self.subTest(method=method):
                response = self.client.request(method, ORIGIN + path)
                self.assertEqual(self.sent[-1][1].get('authorization'), 'Bearer ' + 'a'*64)
                self.assertNotIn('authorization', response.request.headers)
                self.assertNotIn('cf-access-client-secret', response.request.headers)

    def test_artifact_noncanonical_requests_do_not_get_bearer(self):
        path = '/api/a2a/v1/artifacts/12345678-1234-1234-1234-123456789abc'
        cases = [('POST', ORIGIN + path), ('DELETE', ORIGIN + path),
                 ('GET', ORIGIN + path + '/'), ('GET', ORIGIN + path + '?x=1'),
                 ('GET', ORIGIN + path + '#fragment'), ('GET', ORIGIN + path.upper()),
                 ('GET', ORIGIN + path.replace('12345678', '%312345678', 1)),
                 ('GET', ORIGIN + '/api/a2a/v1/artifacts/not-a-uuid'),
                 ('GET', 'https://other.invalid' + path)]
        for method, url in cases:
            with self.subTest(method=method, url=url):
                self.client.request(method, url)
                self.assertNotIn('authorization', self.sent[-1][1])

    def test_artifact_explicit_authorization_is_preserved(self):
        url = ORIGIN + '/api/a2a/v1/artifacts/12345678-1234-1234-1234-123456789abc'
        self.client.get(url, headers={'Authorization': 'Bearer invalid'})
        self.assertEqual(self.sent[-1][1]['authorization'], 'Bearer invalid')

    def test_artifact_rejects_noncanonical_origin(self):
        path = '/api/a2a/v1/artifacts/12345678-1234-1234-1234-123456789abc'
        for origin in (ORIGIN.replace('https:', 'http:'), ORIGIN + ':444',
                       ORIGIN.replace('https://', 'https://user@')):
            with self.subTest(origin=origin), self.assertRaises(ValueError):
                self.client.get(origin + path)
        self.assertEqual(self.sent, [])

    def test_no_secrets_missing(self):
        uninstall()
        with self.assertRaises(ValueError): install('a'*64,'','')

if __name__=='__main__': unittest.main()
