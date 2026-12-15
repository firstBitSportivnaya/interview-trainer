import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

function source(name: string): string {
  return readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");
}

test("страницы и браузерный код не открывают сокет, слушает только веб", () => {
  const pages = source("web-pages.ts");
  const client = source("web-client.ts");
  const web = source("web.ts");
  for (const text of [pages, client]) {
    assert.equal(text.includes("node:http"), false);
    assert.equal(text.includes("createServer"), false);
    assert.equal(text.includes(".listen("), false);
  }
  assert.equal(web.includes("export function startWeb"), true);
  assert.equal(web.includes("server.listen"), true);
  assert.equal(web.includes("127.0.0.1"), true);
  assert.equal(/from\s+["'][^"']*trainer[^"']*["']/.test(client), false);
  assert.equal(/from\s+["'][^"']*web\.ts["']/.test(`${pages}\n${client}`), false);
});
