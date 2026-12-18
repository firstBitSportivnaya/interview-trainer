import { join } from "node:path";

import { liveEncoder, localEmbeddings } from "./embeddings.ts";
import { liveModel } from "./model.ts";
import { openTrainer } from "./trainer.ts";
import { startWeb, type InstallationMode } from "./web.ts";

/** Каталог владельца. Он в .gitignore, вместе с секретами ключей. */
const ownerDirectory = join(process.cwd(), "data");

/** Веса multilingual-e5-small лежат на установке. Пока каталога нет, ход идёт без фрагмента и сеть не зовётся. */
const embeddings = localEmbeddings(liveEncoder(join(ownerDirectory, "models", "multilingual-e5-small")));

const args = process.argv.slice(2);

function flagValue(name: string): string | undefined {
  const inline = args.find((arg) => arg.startsWith(`${name}=`));
  if (inline) {
    return inline.slice(name.length + 1);
  }
  const index = args.indexOf(name);
  if (index < 0) {
    return undefined;
  }
  const value = args[index + 1];
  return value !== undefined && !value.startsWith("--") ? value : undefined;
}

if (args.includes("--entrance")) {
  const bindAddress = flagValue("--bind") ?? "127.0.0.1";
  const hostNames = (flagValue("--hosts") ?? "127.0.0.1,localhost")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  const certPath = flagValue("--tls-cert");
  const keyPath = flagValue("--tls-key");
  const mode: InstallationMode = {
    server: true,
    bindAddress,
    hostNames,
    tls: certPath || keyPath ? { certPath, keyPath } : undefined,
  };
  const server = await startWeb(
    openTrainer(ownerDirectory, liveModel(), embeddings, { entrance: true }),
    4173,
    mode,
  );
  const address = server.address();
  if (address && typeof address === "object") {
    const scheme = certPath && keyPath ? "https" : "http";
    console.log(`${scheme}://${formatListenHost(address.address)}:${address.port}`);
  }
} else {
  const server = await startWeb(openTrainer(ownerDirectory, liveModel(), embeddings), 4173);
  const address = server.address();
  if (address && typeof address === "object") {
    console.log(`http://${formatListenHost(address.address)}:${address.port}`);
  }
}

function formatListenHost(address: string): string {
  return address.includes(":") ? `[${address}]` : address;
}
