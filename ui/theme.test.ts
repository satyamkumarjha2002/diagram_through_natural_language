// The two palettes stay complete and agree with the colours drawn from code. Read as text: ui/theme.ts needs a browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("./app.css", import.meta.url), "utf8");
const code = readFileSync(new URL("./theme.ts", import.meta.url), "utf8");

/** The custom properties one palette block of app.css sets, by name. */
function palette(selector: string): Map<string, string> {
  const at = css.indexOf(`${selector} {`);
  assert.ok(at >= 0, `app.css has no ${selector} block`);
  const body = css.slice(at, css.indexOf("}", at));
  return new Map([...body.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
}

test("the dark palette sets every colour the light one does, and the page uses no colour outside them", () => {
  const [light, dark] = [palette(":root"), palette(':root[data-theme="dark"]')];
  assert.deepEqual([...dark.keys()].sort(), [...light.keys()].sort());
  const rules = css.replace(/:root(\[data-theme="dark"\])? \{[^}]*\}/g, "").replace(/@keyframes[^\n]*/g, "");
  assert.deepEqual(rules.match(/#[0-9a-f]{3,8}\b|rgba?\(/gi) ?? [], [], "a colour written into a rule does not follow the theme");
  for (const name of rules.match(/var\((--[\w-]+)\)/g) ?? []) if (!name.startsWith("var(--xy")) assert.ok(light.has(name.slice(4, -1)), `${name} is not in the palettes`);
});

test("the arrowheads drawn from code match the arrow lines app.css draws, in both themes", () => {
  for (const [theme, selector] of [["light", ":root"], ["dark", ':root[data-theme="dark"]']] as const) {
    const m = code.match(new RegExp(`${theme}: \\{ ink: "(#\\w+)", accent: "(#\\w+)", later: "(#\\w+)"`));
    assert.ok(m, `theme.ts has no ${theme} palette`);
    const p = palette(selector);
    assert.deepEqual([m[1], m[2], m[3]], [p.get("--edge"), p.get("--accent"), p.get("--later")], theme);
  }
});
