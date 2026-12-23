"""Download the two programs the app carries inside it, check them, and put them in android/third_party/.

- Node.js for Android (nodejs-mobile): runs the Baby Monitor server on the phone.
- cloudflared, built for Android by Termux: makes the free internet link.

Usage: python android/tools/fetch_deps.py
"""
import hashlib
import io
import os
import shutil
import sys
import tarfile
import urllib.request
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(os.path.dirname(HERE), 'third_party')
CACHE = os.path.join(OUT, 'downloads')

NODE = ('https://github.com/nodejs-mobile/nodejs-mobile/releases/download/v18.20.4/nodejs-mobile-v18.20.4-android.zip',
        'bd7321eaa1a7602fbe0bb87302df2d79d87835cf4363fbdd17c350dbb485c2af')
TERMUX = 'https://packages.termux.dev/apt/termux-main/pool/main/c/cloudflared/'
CLOUDFLARED = {
    # Android ABI: (Termux file, sha256)
    'arm64-v8a': ('cloudflared_2026.12.2_aarch64.deb', '80698b072b98ca2ac1d1ea32afea60274466df8f8e588ea428fe176d531849e1'),
    'armeabi-v7a': ('cloudflared_2026.12.2_arm.deb', '59fdf70be942bcefa397f98c48259d7c4c3422392a82b39c23352160e96aca8e'),
}


def fetch(url, sha, name):
    os.makedirs(CACHE, exist_ok=True)
    path = os.path.join(CACHE, name)
    if not (os.path.exists(path) and sha256(path) == sha):
        print('downloading', url)
        with urllib.request.urlopen(url) as r, open(path + '.part', 'wb') as f:
            shutil.copyfileobj(r, f)
        os.replace(path + '.part', path)
    got = sha256(path)
    if got != sha:
        sys.exit(f'Checksum mismatch for {name}: {got}')
    return path


def sha256(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for block in iter(lambda: f.read(1 << 20), b''):
            h.update(block)
    return h.hexdigest()


def deb_member(deb_path, wanted_suffix):
    """Return the bytes of one file inside a .deb (ar archive holding data.tar.xz)."""
    data = open(deb_path, 'rb').read()
    assert data[:8] == b'!<arch>\n', 'not a .deb'
    pos = 8
    while pos < len(data):
        header = data[pos:pos + 60]
        name = header[:16].decode().strip().rstrip('/')
        size = int(header[48:58].decode().strip())
        body = data[pos + 60:pos + 60 + size]
        pos += 60 + size + (size & 1)
        if name.startswith('data.tar'):
            with tarfile.open(fileobj=io.BytesIO(body)) as t:
                for m in t.getmembers():
                    if m.isfile() and m.name.endswith(wanted_suffix):
                        return t.extractfile(m).read()
    raise RuntimeError('cloudflared not found in ' + deb_path)


def main():
    zpath = fetch(NODE[0], NODE[1], os.path.basename(NODE[0]))
    with zipfile.ZipFile(zpath) as z:
        for info in z.infolist():
            n = info.filename
            if n.startswith('nodejs-mobile/'):
                n = n[len('nodejs-mobile/'):]
            if n.startswith('include/'):
                dest = os.path.join(OUT, 'nodejs-mobile', n)
            elif n.startswith('bin/') and n.endswith('libnode.so'):
                abi = n.split('/')[1]
                if abi not in CLOUDFLARED:
                    continue
                dest = os.path.join(OUT, 'jniLibs', abi, 'libnode.so')
            else:
                continue
            if info.is_dir():
                continue
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            with z.open(info) as src, open(dest, 'wb') as out:
                shutil.copyfileobj(src, out)
    for abi in CLOUDFLARED:
        if not os.path.exists(os.path.join(OUT, 'jniLibs', abi, 'libnode.so')):
            sys.exit('libnode.so missing for ' + abi)
    print('Node.js for Android ready')

    for abi, (name, sha) in CLOUDFLARED.items():
        deb = fetch(TERMUX + name, sha, name)
        dest = os.path.join(OUT, 'jniLibs', abi, 'libcloudflared.so')
        with open(dest, 'wb') as f:
            f.write(deb_member(deb, '/bin/cloudflared'))
        print('cloudflared ready for', abi)


if __name__ == '__main__':
    main()
