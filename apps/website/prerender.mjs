// Runs after `vite build`: writes the homepage markup into dist/index.html so
// crawlers that do not run JavaScript still see the content.
import fs from "node:fs";
import { createServer } from "vite";
import { createElement } from "react";
import { renderToString } from "react-dom/server";

const shell = fs.readFileSync("dist/index.html", "utf8");
const marker = '<div id="root"></div>';
if (!shell.includes(marker)) throw new Error(`prerender: ${marker} not found in dist/index.html`);

// /pair renders a different component, so it keeps the empty shell.
fs.writeFileSync("dist/pair.html", shell);

const vite = await createServer({ server: { middlewareMode: true }, appType: "custom" });
try {
  const { default: App } = await vite.ssrLoadModule("/src/App.tsx");
  const html = renderToString(createElement(App));
  if (!html.includes("<h1")) throw new Error("prerender: no <h1> in the rendered markup");
  fs.writeFileSync("dist/index.html", shell.replace(marker, () => `<div id="root">${html}</div>`));
  console.log(`prerendered dist/index.html (${html.length} bytes of markup)`);
} finally {
  await vite.close();
}
