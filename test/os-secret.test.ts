import assert from "node:assert/strict";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { openSecret, sealSecret } from "../src/os-secret.ts";

const LINUX_FLAG = "INTERVIEW_TRAINER_LINUX_SEAL";
const LINUX_KEY = join(tmpdir(), "interview-trainer-seal.key");

/** Запускает проверку без флага и возвращает прежнее значение. */
function withoutFlag(run: () => void): void {
  const before = process.env[LINUX_FLAG];
  delete process.env[LINUX_FLAG];
  try {
    run();
  } finally {
    if (before === undefined) {
      delete process.env[LINUX_FLAG];
    } else {
      process.env[LINUX_FLAG] = before;
    }
  }
}

test("без флага Linux не пишет ключ свёртки в каталог временных файлов", { skip: process.platform !== "linux" }, () => {
  rmSync(LINUX_KEY, { force: true });
  withoutFlag(() => {
    assert.throws(() => sealSecret("секрет-проверки"));
    assert.equal(existsSync(LINUX_KEY), false);
  });
});

test("с флагом проверки Linux сворачивает и читает секрет", { skip: process.platform !== "linux" }, () => {
  const before = process.env[LINUX_FLAG];
  process.env[LINUX_FLAG] = "1";
  try {
    const sealed = sealSecret("секрет-проверки");
    assert.equal(sealed.startsWith("sealed:linux:"), true);
    assert.equal(openSecret(sealed), "секрет-проверки");
  } finally {
    if (before === undefined) {
      delete process.env[LINUX_FLAG];
    } else {
      process.env[LINUX_FLAG] = before;
    }
  }
});

test("без флага подменённый файл ключа секретом не становится", { skip: process.platform !== "linux" }, () => {
  writeFileSync(LINUX_KEY, randomBytes(32));
  withoutFlag(() => {
    assert.equal(openSecret("sealed:linux:AAAA"), undefined);
  });
});

test("Windows по-прежнему DPAPI и файл в каталоге временных файлов не трогает", { skip: process.platform !== "win32" }, () => {
  rmSync(LINUX_KEY, { force: true });
  const sealed = sealSecret("секрет-окна");
  assert.equal(sealed.startsWith("sealed:dpapi:"), true);
  assert.equal(openSecret(sealed), "секрет-окна");
  assert.equal(existsSync(LINUX_KEY), false);
});
