import { GrowthEngineHandler } from "@growth-engine/sdk-server";

export const runtime = "nodejs";

const sdk = GrowthEngineHandler({
  brainApiUrl: process.env.BRAIN_API_URL,
  brainApiKey: process.env.BRAIN_API_KEY,
  tursoUrl: process.env.TURSO_DATABASE_URL,
  tursoAuthToken: process.env.TURSO_AUTH_TOKEN,
  structuralLinks: true,
  securityHeaders: true,
});

// This site uses only published blog content and Lucy's capability check.
export function GET(request: Request) {
  const url = new URL(request.url);
  if (
    url.pathname === "/api/rs/sdk-status" ||
    (url.pathname === "/api/rs/content" &&
      url.searchParams.get("type") === "blog")
  )
    return sdk.GET(request);
  return new Response(null, { status: 404 });
}
