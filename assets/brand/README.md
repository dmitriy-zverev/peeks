# Peeks artwork

![Six icon finishes and the wordmark](preview.png)

From left to right, the first row shows Matte Black (default), Liquid Glass and Obsidian. The second row shows Pure Minimal, Silver and Inverted. Glass and metal are static finishes.

Each finish has an SVG source, a transparent 1024 px PNG and a macOS ICNS bundle. Use logo.svg for the horizontal lockup and mark.svg for the standalone symbol. Both have white counterparts.

Run `node scripts/brand.mjs` from the repository root with project dependencies installed to regenerate the artwork, Tauri desktop icons, template menu bar states and favicon. The preview and all 24 working frames are generated from the same artwork.
