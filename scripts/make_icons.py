import asyncio, sys
from playwright.async_api import async_playwright
from PIL import Image

def svg(bg, size, glyph="#FFFFFF", pad=0.0):
    r = size * 0.22
    s = size
    sw = s * 0.07
    return f'''<svg xmlns="http://www.w3.org/2000/svg" width="{s}" height="{s}" viewBox="0 0 {s} {s}">
<rect x="{pad}" y="{pad}" width="{s-2*pad}" height="{s-2*pad}" rx="{r}" fill="{bg}"/>
<g fill="none" stroke="{glyph}" stroke-width="{sw}" stroke-linecap="round" stroke-linejoin="round">
<rect x="{s*0.25}" y="{s*0.2}" width="{s*0.5}" height="{s*0.6}" rx="{s*0.08}"/>
<circle cx="{s*0.5}" cy="{s*0.55}" r="{s*0.14}"/>
<path d="M{s*0.34} {s*0.3}h{s*0.04}M{s*0.47} {s*0.3}h{s*0.17}"/>
</g></svg>'''

async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch()
        pg = await b.new_page(device_scale_factor=1)
        async def render(svgtxt, size, out):
            await pg.set_viewport_size({"width": size, "height": size})
            await pg.set_content(f'<html><body style="margin:0;background:transparent">{svgtxt}</body></html>')
            await pg.screenshot(path=out, omit_background=True, clip={"x":0,"y":0,"width":size,"height":size})
        await render(svg("#0F5F57", 512), 512, "build/icon.png")
        for name, bg in [("tray", "#0F5F57"), ("tray-running", "#2A9D8A"), ("tray-done", "#E8862E")]:
            await render(svg(bg, 16, pad=0), 16, f"build/{name}.png")
            await render(svg(bg, 32, pad=0), 32, f"build/{name}@2x.png")
        await b.close()
    im = Image.open("build/icon.png").convert("RGBA")
    im.save("build/icon.ico", sizes=[(16,16),(24,24),(32,32),(48,48),(64,64),(128,128),(256,256)])

asyncio.run(main())
