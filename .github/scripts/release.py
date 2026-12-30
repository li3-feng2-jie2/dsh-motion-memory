#!/usr/bin/env python3
"""GitHub Release 打包脚本（只用标准库）。

用法：python .github/scripts/release.py v0.7.2

做三件事：
  1. 校验：tag 去 v 后必须等于 package.json / compat.json / MANIFEST.json 的版本；
     MANIFEST.json 里的每个文件（按 LF 归一化后的 sha256）必须存在且内容一致。
  2. 打包：生成 dist/dsh-motion-memory-<tag>.zip（排除 .git / .github / dist /
     node_modules / MAINTENANCE*.md）。
  3. 写更新说明：从 README.md 顶部的「v<版本> 更新」引用块提取，写到 dist/release-notes.md。
"""
import hashlib
import json
import os
import sys
import zipfile

ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
OUT_DIR = os.path.join(ROOT, 'dist')
SKIP_DIRS = {'.git', '.github', 'dist', 'node_modules'}


def fail(msg):
    print('FAIL: ' + msg)
    sys.exit(1)


def sha256_lf(path):
    with open(path, 'rb') as f:
        return hashlib.sha256(f.read().replace(b'\r\n', b'\n')).hexdigest()


def check(tag):
    ver = tag[1:] if tag.startswith('v') else tag
    files = {}
    for name in ('package.json', 'compat.json', 'MANIFEST.json'):
        with open(os.path.join(ROOT, name), encoding='utf-8') as f:
            files[name] = json.load(f)
    for name, field in (('package.json', 'version'), ('compat.json', 'current'), ('MANIFEST.json', 'version')):
        val = files[name].get(field)
        if val != ver:
            fail('%s.%s 是 %r，与 tag %s 不一致' % (name, field, val, tag))
    manifest = files['MANIFEST.json']
    bad = []
    for rel, want in manifest.get('files', {}).items():
        p = os.path.join(ROOT, rel.replace('/', os.sep))
        if not os.path.isfile(p):
            bad.append(rel + '（缺文件）')
        elif 'sha256:' + sha256_lf(p) != want:
            bad.append(rel + '（sha256 不符）')
    if bad:
        fail('MANIFEST.json 校验失败：\n  ' + '\n  '.join(bad))
    with open(os.path.join(ROOT, 'README.md'), encoding='utf-8') as f:
        readme = f.read()
    if ('v' + ver) not in readme:
        fail('README.md 里没写 v' + ver + ' 的更新说明')
    print('校验通过：v%s，MANIFEST %d 个文件全部匹配' % (ver, len(manifest.get('files', {}))))


def notes(tag):
    ver = tag[1:] if tag.startswith('v') else tag
    with open(os.path.join(ROOT, 'README.md'), encoding='utf-8') as f:
        lines = f.read().splitlines()
    out = []
    started = False
    for line in lines:
        if not started:
            if ('**v%s 更新**' % ver) in line:
                started = True
                out.append(line.lstrip('> ').strip())
            continue
        if line.startswith('>'):
            out.append(line.lstrip('>').strip())
        elif line.strip() == '':
            if out:
                break
        else:
            break
    if not out:
        out = ['v%s 更新（详见仓库 README.md）' % ver]
    return '\n'.join(out).rstrip() + '\n'


def pack(tag):
    os.makedirs(OUT_DIR, exist_ok=True)
    zp = os.path.join(OUT_DIR, 'dsh-motion-memory-%s.zip' % tag)
    prefix = 'dsh-motion-memory-%s/' % tag
    n = 0
    with zipfile.ZipFile(zp, 'w', zipfile.ZIP_DEFLATED) as z:
        for dp, dn, fn in os.walk(ROOT):
            dn[:] = [d for d in dn if d not in SKIP_DIRS]
            for name in fn:
                p = os.path.join(dp, name)
                rel = os.path.relpath(p, ROOT).replace(os.sep, '/')
                if rel.split('/')[0].startswith('MAINTENANCE'):
                    continue
                z.write(p, prefix + rel)
                n += 1
    print('打包完成：%s（%d 个文件）' % (zp, n))


def main():
    if len(sys.argv) < 2:
        fail('用法：python .github/scripts/release.py <tag>，例如 v0.7.2')
    tag = sys.argv[1]
    check(tag)
    pack(tag)
    notes_path = os.path.join(OUT_DIR, 'release-notes.md')
    with open(notes_path, 'w', encoding='utf-8', newline='\n') as f:
        f.write(notes(tag))
    print('更新说明：%s' % notes_path)


if __name__ == '__main__':
    main()
