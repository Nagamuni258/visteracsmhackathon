"""Build src/assets/icons.woff2: Material Symbols with only the icons the app uses.

Run after adding an icon (needs: pip install fonttools brotli):
    python scripts/subset-icons.py
`npm test` fails when an icon used in the code is missing from the font.
"""
import json
import pathlib
import subprocess

from fontTools import subset
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer

root = pathlib.Path(__file__).resolve().parent.parent
names = subprocess.run(["node", str(root / "scripts" / "icon-names.mjs")], capture_output=True, text=True, check=True).stdout.split()

font = TTFont(root / "node_modules" / "material-symbols" / "material-symbols-outlined.woff2")
font = instancer.instantiateVariableFont(font, {"FILL": 0, "GRAD": 0, "opsz": 24, "wght": 400})

# An icon is a ligature: the letters of its name become one glyph
wanted = set(names)
found = set()
cmap = font.getBestCmap()
letter = {g: chr(c) for c, g in cmap.items()}
for lookup in font["GSUB"].table.LookupList.Lookup:
    for st in lookup.SubTable:
        st = getattr(st, "ExtSubTable", st)
        if not hasattr(st, "ligatures"):
            continue
        for first, ligs in list(st.ligatures.items()):
            keep = []
            for lig in ligs:
                name = "".join(letter.get(g, "?") for g in [first] + lig.Component)
                if name in wanted:
                    keep.append(lig)
                    found.add(name)
            if keep:
                st.ligatures[first] = keep
            else:
                del st.ligatures[first]
missing = wanted - found
if missing:
    raise SystemExit(f"not in the font: {sorted(missing)}")

options = subset.Options(flavor="woff2", layout_features=["*"], hinting=False, notdef_outline=False)
s = subset.Subsetter(options)
s.populate(text="".join(sorted(set("".join(names)))))
s.subset(font)
font.flavor = "woff2"
out = root / "src" / "assets" / "icons.woff2"
font.save(out)
(root / "src" / "assets" / "icons.json").write_text(json.dumps(sorted(found), indent=1) + "\n", encoding="utf-8")
print(f"{len(found)} icons, {out.stat().st_size / 1024:.0f} KB")
