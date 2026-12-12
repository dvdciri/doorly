import { createRemoteJWKSet, jwtVerify } from "jose";
export function config(e = process.env) {
  const {
    BANK_HOST: host,
    AUTH0_DOMAIN: domain,
    OWNER_SUB: owner,
    AUTH0_CLIENT_ID: client,
  } = e;
  for (const h of [host, domain])
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(h || "")) throw Error();
  if (!owner || !client) throw Error();
  const issuer = "https://" + domain + "/",
    resource = "https://" + host + "/api/mcp";
  return {
    issuer,
    resource,
    owner,
    client,
    metadata:
      "https://" + host + "/.well-known/oauth-protected-resource/api/mcp",
  };
}
const keys = new Map();
export async function verify(token, c, key) {
  if (!key) {
    if (!keys.has(c.issuer))
      keys.set(
        c.issuer,
        createRemoteJWKSet(new URL(".well-known/jwks.json", c.issuer)),
      );
    key = keys.get(c.issuer);
  }
  const { payload: p } = await jwtVerify(token, key, {
    issuer: c.issuer,
    audience: c.resource,
    algorithms: ["RS256"],
    maxTokenAge: "15m",
    requiredClaims: ["exp", "iat", "sub"],
  });
  return (
    p.exp > p.iat &&
    p.exp - p.iat <= 900 &&
    p.sub === c.owner &&
    p.azp === c.client &&
    typeof p.scope === "string" &&
    p.scope.split(" ").includes("bank:read")
  );
}
