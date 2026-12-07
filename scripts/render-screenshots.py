#!/usr/bin/env python3
"""Render terminal-style screenshots from real verdict JSON in evidence/.

The verdicts are live CoinGecko runs captured by the CLI; this script
only typesets them. Regenerate after re-capturing evidence:
  python3 scripts/render-screenshots.py
"""
import json
from PIL import Image, ImageDraw, ImageFont

FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf"
BG, FG, DIM = (13, 17, 23), (230, 237, 243), (139, 148, 158)
COLORS = {"pass": (63, 185, 80), "warn": (210, 153, 34), "block": (248, 81, 73)}
DECISION = {"ALLOW": (63, 185, 80), "FLAG": (210, 153, 34), "BLOCK": (248, 81, 73)}

SHOTS = [
    ("evidence/verdict-usdc-allow.json", "docs/screenshot-allow.png",
     "$ node src/index.ts --quote examples/quote-usdc.json"),
    ("evidence/verdict-sol-block.json", "docs/screenshot-block.png",
     "$ node src/index.ts --token solana --quoted 68.39 --amount 250 --mint So111...112"),
    ("evidence/verdict-bonk-flag.json", "docs/screenshot-flag.png",
     "$ node src/index.ts --quote examples/quote-bonk.json"),
]

def render(verdict_path, out_path, command):
    v = json.load(open(verdict_path))
    lines = [(command, DIM), ("", FG),
             (f"decision: {v['decision']}   deviation: {v['deviationBps']} bps   "
              f"market: ${v['marketPriceUsd']}   quoted: ${v['quotedPriceUsd']}", DECISION[v["decision"]]),
             ("", FG)]
    for r in v["reasons"]:
        lines.append((f"{r['outcome'].upper():5} {r['check']:22} {r['observed']}", COLORS[r["outcome"]]))
    lines += [("", FG),
              (f"data: CoinGecko live, fetched {v['dataFetchedAt']}", DIM),
              ("Market data by CoinGecko", DIM)]
    font = ImageFont.truetype(FONT, 17)
    bold = ImageFont.truetype(FONT.replace("Mono.ttf", "Mono-Bold.ttf"), 17)
    width = max(int(draw_len(t, font)) for t, _ in lines) + 48
    height = 28 * len(lines) + 56
    img = Image.new("RGB", (width, height), BG)
    d = ImageDraw.Draw(img)
    d.rectangle([0, 0, width, 34], fill=(22, 27, 34))
    for i, c in enumerate([(248, 81, 73), (210, 153, 34), (63, 185, 80)]):
        d.ellipse([14 + i * 22, 11, 26 + i * 22, 23], fill=c)
    d.text((84, 8), "Payguard PriceCheck", font=font, fill=DIM)
    y = 48
    for text, color in lines:
        d.text((24, y), text, font=bold if text.startswith("decision") else font, fill=color)
        y += 28
    img.save(out_path)
    print(out_path, img.size)

def draw_len(text, font):
    return font.getlength(text)

for args in SHOTS:
    render(*args)
