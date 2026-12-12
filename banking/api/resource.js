import { config } from "../auth.js";
export default {
  fetch() {
    try {
      const { issuer, resource } = config();
      return Response.json({
        resource,
        authorization_servers: [issuer],
        scopes_supported: ["bank:read"],
        bearer_methods_supported: ["header"],
      });
    } catch {
      return new Response(null, { status: 503 });
    }
  },
};
