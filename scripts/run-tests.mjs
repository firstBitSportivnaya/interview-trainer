import { spawnSync } from "node:child_process";

/**
 * Запуск набора тестов.
 * На windows-latest в CI старт процесса дороже самих тестов, поэтому весь набор идёт одним
 * процессом. Локально и на Ubuntu остаётся обычный параллельный прогон.
 */
const singleProcess = process.platform === "win32" && process.env.CI === "true";
const flags = singleProcess ? ["--experimental-test-isolation=none", "--test"] : ["--test"];
const result = spawnSync(process.execPath, flags, { stdio: "inherit" });
process.exit(result.status ?? 1);
