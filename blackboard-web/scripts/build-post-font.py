#!/usr/bin/env python3
"""Build the #42 D4 PDF-export CJK font subset and its charset list.

Inputs (all committed):
  blackboard-web/scripts/post-font/codepoints.json     requested ranges and characters
  blackboard-web/scripts/post-font/build-config.json   source font, checksums and build parameters

Usage:
  python3 blackboard-web/scripts/build-post-font.py --zip <02_NotoSansCJK-TTF-VF.zip> [--check] [--out <dir>]
  python3 blackboard-web/scripts/build-post-font.py --source <NotoSansSC-VF.ttf> [--license <LICENSE>] [--check] [--out <dir>]

--zip      Official release archive; verifies its sha256 and extracts the font and license.
--source   Extracted variable TrueType font. Its sha256 must match build-config.json.
--license  Optional OFL text shipped in the same release; copied verbatim.
--check    Do not write; rebuild and fail if the committed outputs differ.
--out      Output directory (default: blackboard-web/assets/fonts/). With --check, directory to compare against.

<hash> = first 10 hex chars of the file's sha256.
Full reproduction commands: blackboard-web/scripts/post-font/README.md
"""
import argparse
import hashlib
import json
import os
import shutil
import sys
import tempfile
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
OUT_DIR = os.path.normpath(os.path.join(HERE, "..", "assets", "fonts"))
INPUT_DIR = os.path.join(HERE, "post-font")


def read_input(name):
    with open(os.path.join(INPUT_DIR, name), encoding="utf-8") as f:
        return json.load(f)


CONFIG = read_input("build-config.json")
DEFINITION = read_input("codepoints.json")
SOURCE = CONFIG["source"]
HASH_LEN = CONFIG["filenameHashLength"]


def parse_cp(value):
    if not value.startswith("U+"):
        sys.exit("invalid code point: " + value)
    return int(value[2:], 16)


def gb2312_codepoints():
    g = DEFINITION["gb2312"]
    if not g["enabled"]:
        return set()
    hi0, hi1 = (int(x, 16) for x in g["highBytes"])
    lo0, lo1 = (int(x, 16) for x in g["lowBytes"])
    cps = set()
    for hi in range(hi0, hi1 + 1):
        for lo in range(lo0, lo1 + 1):
            try:
                ch = bytes([hi, lo]).decode(g["encoding"])
            except UnicodeDecodeError:
                continue
            cps.add(ord(ch))
    return cps


def wanted_codepoints():
    gb = gb2312_codepoints()
    h0, h1 = (parse_cp(x) for x in DEFINITION["gb2312"]["hanziRange"])
    han = {c for c in gb if h0 <= c <= h1}
    want = set(gb)
    for r in DEFINITION["ranges"]:
        want |= set(range(parse_cp(r["start"]), parse_cp(r["end"]) + 1))
    for entry in DEFINITION["characters"]:
        want |= {ord(c) for c in entry["text"]}
    return want, han


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def encode_json(value, ascii_only=False, compact=False):
    if compact:
        text = json.dumps(value, ensure_ascii=ascii_only, separators=(",", ":"))
    else:
        text = json.dumps(value, ensure_ascii=ascii_only, indent=2)
    return (text + "\n").encode("utf-8")


def build(source):
    import fontTools
    from fontTools import subset
    from fontTools.ttLib import TTFont
    from fontTools.varLib import instancer

    actual = sha256_file(source)
    if actual != SOURCE["sha256"]:
        sys.exit(f"source sha256 mismatch: {actual} != {SOURCE['sha256']}")
    if fontTools.version != CONFIG["tools"]["fontTools"]:
        sys.exit(f"fontTools version {fontTools.version} != {CONFIG['tools']['fontTools']}")

    want, han = wanted_codepoints()
    expected = DEFINITION["gb2312"]["expectedHanzi"]
    if len(han) != expected:
        sys.exit(f"GB2312 hanzi count {len(han)} != {expected}")

    with tempfile.TemporaryDirectory() as tmp:
        ic = CONFIG["instancer"]
        static = instancer.instantiateVariableFont(
            TTFont(source), ic["axes"], inplace=ic["inplace"], updateFontNames=ic["updateFontNames"]
        )
        static_path = os.path.join(tmp, "static-regular.ttf")
        static.recalcTimestamp = ic["recalcTimestamp"]
        static.save(static_path)

        sub_path = os.path.join(tmp, "subset.ttf")
        replacements = {
            "<static-regular.ttf>": static_path,
            "<comma-separated U+XXXX from codepoints.json>": ",".join("U+%04X" % c for c in sorted(want)),
            "<subset.ttf>": sub_path,
        }
        args = []
        for arg in CONFIG["pyftsubset"]["arguments"]:
            for key, value in replacements.items():
                arg = arg.replace(key, value)
            args.append(arg)
        subset.main(args)

        font = TTFont(sub_path)
        if "glyf" not in font or "CFF " in font or "CFF2" in font:
            sys.exit("subset is not a glyf-outline TrueType font")
        cmap = sorted(font.getBestCmap().keys())
        source_cmap = set(TTFont(source).getBestCmap().keys())
        missing = sorted((want & source_cmap) - set(cmap))
        if missing:
            sys.exit("subset misses requested code points: " + " ".join("U+%04X" % c for c in missing))
        for required in DEFINITION["required"]:
            if parse_cp(required) not in cmap:
                sys.exit("required code point missing from subset: " + required)

        with open(sub_path, "rb") as f:
            ttf_bytes = f.read()
        ttf_hash = hashlib.sha256(ttf_bytes).hexdigest()
        ttf_name = f"post-cjk-subset.{ttf_hash[:HASH_LEN]}.ttf"

        json_bytes = encode_json({"version": 1, "font": ttf_name, "codepoints": cmap}, ascii_only=True, compact=True)
        json_hash = hashlib.sha256(json_bytes).hexdigest()
        json_name = f"post-cjk-charset.{json_hash[:HASH_LEN]}.json"

        manifest_bytes = encode_json(
            {"version": 1, "font": "/assets/fonts/" + ttf_name, "charset": "/assets/fonts/" + json_name},
            ascii_only=True,
        )

        def describe(data):
            return {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}

        record = {
            "source": SOURCE,
            "inputs": {
                name: sha256_file(os.path.join(INPUT_DIR, name))
                for name in ("codepoints.json", "build-config.json")
            },
            "staticInstance": {
                "wght": ic["axes"]["wght"],
                "bytes": os.path.getsize(static_path),
                "sha256": sha256_file(static_path),
            },
            "tools": {"python": sys.version.split()[0], "fontTools": fontTools.version},
            "parameters": {"instancer": ic, "pyftsubset": CONFIG["pyftsubset"]["arguments"]},
            "coverage": {
                "requestedCodepoints": len(want),
                "gb2312Hanzi": len(han),
                "cmapCodepoints": len(cmap),
                "requestedButNotInSource": ["U+%04X" % c for c in sorted(want - source_cmap)],
                "extraInCmap": ["U+%04X" % c for c in sorted(set(cmap) - want)],
                "glyphs": len(font.getGlyphOrder()),
            },
            "outputs": {
                ttf_name: describe(ttf_bytes),
                json_name: describe(json_bytes),
                "post-cjk-manifest.json": describe(manifest_bytes),
            },
        }

    files = {
        ttf_name: ttf_bytes,
        json_name: json_bytes,
        "post-cjk-manifest.json": manifest_bytes,
        "build-record.json": encode_json(record),
    }
    return files, record


def main():
    ap = argparse.ArgumentParser()
    group = ap.add_mutually_exclusive_group(required=True)
    group.add_argument("--zip")
    group.add_argument("--source")
    ap.add_argument("--license")
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--out", default=OUT_DIR)
    a = ap.parse_args()

    with tempfile.TemporaryDirectory() as tmp:
        if a.zip:
            actual = sha256_file(a.zip)
            if actual != SOURCE["archiveSha256"]:
                sys.exit(f"archive sha256 mismatch: {actual} != {SOURCE['archiveSha256']}")
            with zipfile.ZipFile(a.zip) as z:
                a.source = os.path.join(tmp, "source.ttf")
                with open(a.source, "wb") as f:
                    f.write(z.read(SOURCE["member"]))
                if not a.license:
                    a.license = os.path.join(tmp, "LICENSE")
                    with open(a.license, "wb") as f:
                        f.write(z.read(SOURCE["licenseMember"]))

        if a.license:
            lic = sha256_file(a.license)
            if lic != SOURCE["licenseSha256"]:
                sys.exit(f"license sha256 mismatch: {lic}")

        files, record = build(a.source)

        if a.check:
            bad = []
            for name, data in files.items():
                p = os.path.join(a.out, name)
                if not os.path.exists(p):
                    bad.append(name)
                    continue
                with open(p, "rb") as f:
                    if f.read() != data:
                        bad.append(name)
            license_path = os.path.join(a.out, "OFL-NotoSansSC.txt")
            if not os.path.exists(license_path) or sha256_file(license_path) != SOURCE["licenseSha256"]:
                bad.append("OFL-NotoSansSC.txt")
            if bad:
                sys.exit("committed outputs differ: " + ", ".join(bad))
            print("check ok: outputs are reproducible")
            return

        os.makedirs(a.out, exist_ok=True)
        # Move previously generated hashed files to a trash dir; never delete them.
        keep = set(files) | {"OFL-NotoSansSC.txt"}
        trash = os.path.join(os.path.dirname(HERE), ".font-trash")
        for n in sorted(os.listdir(a.out)):
            if n not in keep and (n.startswith("post-cjk-subset.") or n.startswith("post-cjk-charset.")):
                os.makedirs(trash, exist_ok=True)
                target = os.path.join(trash, n)
                if os.path.exists(target):
                    target = os.path.join(tempfile.mkdtemp(dir=trash), n)
                shutil.move(os.path.join(a.out, n), target)
        for name, data in files.items():
            with open(os.path.join(a.out, name), "wb") as f:
                f.write(data)
        if a.license:
            shutil.copyfile(a.license, os.path.join(a.out, "OFL-NotoSansSC.txt"))
        print(json.dumps(record["outputs"], indent=2))


if __name__ == "__main__":
    main()
