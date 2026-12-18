import { generateKeyPairSync, sign } from "node:crypto";

function der(tag: number, content: Buffer): Buffer {
  const length = content.length;
  let header: Buffer;
  if (length < 0x80) {
    header = Buffer.from([tag, length]);
  } else if (length < 0x100) {
    header = Buffer.from([tag, 0x81, length]);
  } else if (length < 0x10000) {
    header = Buffer.from([tag, 0x82, length >> 8, length & 255]);
  } else {
    header = Buffer.from([tag, 0x83, (length >> 16) & 255, (length >> 8) & 255, length & 255]);
  }
  return Buffer.concat([header, content]);
}

function sequence(...items: Buffer[]): Buffer {
  return der(0x30, Buffer.concat(items));
}

function set(...items: Buffer[]): Buffer {
  return der(0x31, Buffer.concat(items));
}

function oid(arcs: number[]): Buffer {
  const bytes = [arcs[0] * 40 + arcs[1]];
  for (const arc of arcs.slice(2)) {
    const stack = [arc & 0x7f];
    let value = arc >> 7;
    while (value > 0) {
      stack.unshift((value & 0x7f) | 0x80);
      value >>= 7;
    }
    bytes.push(...stack);
  }
  return der(0x06, Buffer.from(bytes));
}

/** Самоподписанный сертификат проверки канала. Ключ создаётся на время теста. */
export function selfSignedCertificate(): { cert: string; key: string } {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const algorithm = sequence(oid([1, 2, 840, 113549, 1, 1, 11]), der(0x05, Buffer.alloc(0)));
  const name = sequence(set(sequence(oid([2, 5, 4, 3]), der(0x0c, Buffer.from("localhost")))));
  const validity = sequence(der(0x17, Buffer.from("250101000000Z")), der(0x17, Buffer.from("350101000000Z")));
  const spki = publicKey.export({ type: "spki", format: "der" }) as Buffer;
  const san = sequence(der(0x82, Buffer.from("localhost")), der(0x87, Buffer.from([127, 0, 0, 1])));
  const extension = sequence(oid([2, 5, 29, 17]), der(0x04, san));
  const extensions = der(0xa3, sequence(extension));
  const tbs = sequence(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.from([1])),
    algorithm,
    name,
    validity,
    name,
    spki,
    extensions,
  );
  const signature = sign("sha256", tbs, privateKey);
  const certificate = sequence(tbs, algorithm, der(0x03, Buffer.concat([Buffer.from([0]), signature])));
  const body = certificate
    .toString("base64")
    .match(/.{1,64}/g)
    ?.join("\n") ?? "";
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`,
    key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}
