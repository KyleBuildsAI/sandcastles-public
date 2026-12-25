"""CONNECT-only public egress over a private Unix socket. No TLS interception."""
import ipaddress,json,os,select,socket,socketserver,threading,time
from http.server import BaseHTTPRequestHandler
POLICY='/policy.json'
SOCKET='/bridge/proxy.sock'
GATE=threading.BoundedSemaphore(8)

def public_addresses(host,resolver=socket.getaddrinfo):
    addresses=[]
    for result in resolver(host,443,type=socket.SOCK_STREAM):
        address=ipaddress.ip_address(result[4][0])
        if getattr(address,'ipv4_mapped',None):address=address.ipv4_mapped
        if not address.is_global or address.is_multicast or address.is_reserved:raise ValueError('Destination is not public')
        if str(address) not in addresses:addresses.append(str(address))
    if not addresses:raise ValueError('No public address')
    return addresses

def allowed_authority(authority,hosts):
    if authority.count(':')!=1:raise ValueError('Use a DNS host and port 443')
    host,port=authority.rsplit(':',1)
    if port!='443' or host.lower() not in hosts or any(c not in 'abcdefghijklmnopqrstuvwxyz0123456789.-' for c in host.lower()):raise ValueError('Host is not allowed')
    return host.lower()

class Handler(BaseHTTPRequestHandler):
    protocol_version='HTTP/1.1'
    # Do not prefetch and lose early TLS bytes when switching to the raw tunnel.
    rbufsize=0
    def log_message(self,*args):pass
    def setup(self):
        super().setup();self.connection.settimeout(10)
    def do_CONNECT(self):
        if not GATE.acquire(False):return self.send_error(429)
        upstream=None
        try:
            if len(self.path)>260:raise ValueError()
            with open(POLICY) as f:hosts=json.load(f)['allowed_hosts']
            host=allowed_authority(self.path,hosts)
            addresses=public_addresses(host)
            # Pin the actual socket to the verified address; never resolve host again.
            upstream=socket.create_connection((addresses[0],443),timeout=8)
            self.send_response(200,'Connection established');self.end_headers();self.wfile.flush()
            peers=[self.connection,upstream];deadline=time.monotonic()+120;total=0
            while time.monotonic()<deadline:
                ready,_,_=select.select(peers,[],[],15)
                if not ready:break
                for source in ready:
                    chunk=source.recv(65536)
                    if not chunk:return
                    total+=len(chunk)
                    if total>32*1024*1024:return
                    target=upstream if source is self.connection else self.connection
                    target.sendall(chunk)
        except (ValueError,KeyError,OSError,TypeError):
            if upstream is None:
                try:self.send_error(403,'Destination not permitted')
                except OSError:pass
        finally:
            self.close_connection=True
            if upstream:upstream.close()
            GATE.release()
    def do_GET(self):self.send_error(403,'HTTPS CONNECT required')
    do_POST=do_GET

class Server(socketserver.ThreadingMixIn,socketserver.UnixStreamServer):
    daemon_threads=True
    request_queue_size=8

if __name__=='__main__':
    os.makedirs('/bridge',exist_ok=True)
    try:os.unlink(SOCKET)
    except FileNotFoundError:pass
    with Server(SOCKET,Handler) as server:
        os.chmod(SOCKET,0o666)
        server.serve_forever()
