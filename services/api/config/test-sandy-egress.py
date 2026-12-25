import importlib.util,pathlib,socket,unittest
from unittest.mock import MagicMock,patch
spec=importlib.util.spec_from_file_location('egress',pathlib.Path(__file__).with_name('sandy-egress.py'));egress=importlib.util.module_from_spec(spec);spec.loader.exec_module(egress)
class EgressTests(unittest.TestCase):
    def resolve(self,*addresses):return lambda *a,**k:[(socket.AF_INET,socket.SOCK_STREAM,6,'',(ip,443)) for ip in addresses]
    def test_private_mixed_reserved_multicast_and_tailnet_dns_fail_closed(self):
        for ip in ['127.0.0.1','10.1.2.3','172.18.0.7','192.168.1.1','169.254.169.254','100.64.0.9','224.0.0.1','::1','fd00::1','::ffff:127.0.0.1']:
            with self.subTest(ip=ip),self.assertRaises(ValueError):egress.public_addresses('example.org',self.resolve('93.184.215.14',ip))
        self.assertEqual(egress.public_addresses('example.org',self.resolve('93.184.215.14')),['93.184.215.14'])
    def test_authority_has_an_exact_host_and_https_port(self):
        for authority in ['127.0.0.1:443','example.org:80','example.org.evil.test:443','user@example.org:443','[::1]:443']:
            with self.assertRaises(ValueError):egress.allowed_authority(authority,['example.org'])
        self.assertEqual(egress.allowed_authority('example.org:443',['example.org']),'example.org')
    def test_connection_is_pinned_to_verified_ip_without_second_dns_lookup(self):
        handler=object.__new__(egress.Handler);handler.path='example.org:443';handler.connection=MagicMock();handler.wfile=MagicMock();handler.send_response=MagicMock();handler.end_headers=MagicMock();handler.send_error=MagicMock()
        handler.connection.recv.return_value=b''
        from io import StringIO
        with patch('builtins.open',return_value=StringIO('{"allowed_hosts":["example.org"]}')),patch.object(egress,'public_addresses',return_value=['93.184.215.14']) as resolve,patch.object(egress.socket,'create_connection',return_value=MagicMock()) as connect,patch.object(egress.select,'select',return_value=([handler.connection],[],[])):
            handler.do_CONNECT();resolve.assert_called_once_with('example.org');connect.assert_called_once_with(('93.184.215.14',443),timeout=8)
    def test_connect_preserves_early_tls_bytes_in_the_same_packet(self):
        import tempfile,threading,json
        with tempfile.TemporaryDirectory() as directory:
            policy=pathlib.Path(directory)/'policy.json';policy.write_text(json.dumps({'allowed_hosts':['example.org']}))
            path=str(pathlib.Path(directory)/'proxy.sock');upstream,origin=socket.socketpair();client=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM)
            origin.settimeout(3);client.settimeout(3)
            with patch.object(egress,'POLICY',str(policy)),patch.object(egress,'public_addresses',return_value=['93.184.215.14']),patch.object(egress.socket,'create_connection',return_value=upstream):
                with egress.Server(path,egress.Handler) as server:
                    thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
                    try:
                        client.connect(path);payload=b'early-clienthello-fixture'
                        client.sendall(b'CONNECT example.org:443 HTTP/1.1\r\nHost: example.org:443\r\n\r\n'+payload)
                        self.assertEqual(origin.recv(100),payload)
                        self.assertIn(b'200 Connection established',client.recv(4096))
                    finally:
                        client.close();origin.close();server.shutdown();thread.join(3)
if __name__=='__main__':unittest.main()
