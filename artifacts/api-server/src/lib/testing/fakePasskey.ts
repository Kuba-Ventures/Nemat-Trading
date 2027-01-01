import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";

// A software passkey that makes real signatures, so the tests run the real
// checks. The options let a test lie about one thing at a time.
type Lies = { origin?: string; rpID?: string; challenge?: string; userVerified?: boolean };

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest();
const b64 = (data: Buffer | string) => Buffer.from(data).toString("base64url");
// Minimal CBOR: byte strings, text and small maps are all a passkey needs.
const head = (type: number, n: number) => (n < 24 ? Buffer.from([type | n]) : n < 256 ? Buffer.from([type | 24, n]) : Buffer.from([type | 25, n >> 8, n & 255]));
const bytes = (data: Buffer) => Buffer.concat([head(0x40, data.length), data]);
const text = (data: string) => Buffer.concat([head(0x60, data.length), Buffer.from(data)]);

export function fakePasskey(origin: string) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const id = randomBytes(32);
  let counter = 0;

  const authData = (lies: Lies, extra = Buffer.alloc(0)) => {
    const count = Buffer.alloc(4);
    count.writeUInt32BE(++counter);
    const flags = 0x01 | (lies.userVerified === false ? 0 : 0x04) | (extra.length ? 0x40 : 0);
    return Buffer.concat([sha256(lies.rpID ?? new URL(origin).hostname), Buffer.from([flags]), count, extra]);
  };
  const clientData = (type: string, challenge: string, lies: Lies) =>
    Buffer.from(JSON.stringify({ type, challenge: lies.challenge ?? challenge, origin: lies.origin ?? origin, crossOrigin: false }));
  const wrap = (response: object) => ({ id: b64(id), rawId: b64(id), type: "public-key", clientExtensionResults: {}, response });

  return {
    id: b64(id),
    create(options: { challenge: string }, lies: Lies = {}) {
      const coseKey = Buffer.concat([
        Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21]),
        bytes(Buffer.from(jwk.x!, "base64url")),
        Buffer.from([0x22]),
        bytes(Buffer.from(jwk.y!, "base64url")),
      ]);
      const credential = Buffer.concat([Buffer.alloc(16), Buffer.from([0, id.length]), id, coseKey]);
      const attestationObject = Buffer.concat([
        Buffer.from([0xa3]), text("fmt"), text("none"), text("attStmt"), Buffer.from([0xa0]), text("authData"), bytes(authData(lies, credential)),
      ]);
      return wrap({
        clientDataJSON: b64(clientData("webauthn.create", options.challenge, lies)),
        attestationObject: b64(attestationObject),
        transports: ["internal"],
      });
    },
    get(options: { challenge: string }, lies: Lies = {}) {
      const data = authData(lies);
      const client = clientData("webauthn.get", options.challenge, lies);
      return wrap({
        clientDataJSON: b64(client),
        authenticatorData: b64(data),
        signature: b64(sign("sha256", Buffer.concat([data, sha256(client)]), privateKey)),
      });
    },
  };
}
