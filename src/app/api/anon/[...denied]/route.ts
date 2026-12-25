import { CORS_HEADERS } from "@/shared/utils/cors";
import { inspectAnonPath } from "@/lib/guardrails/anonPolicy";

function buildAnonDenyResponse(request: Request): Response {
  const inspection = inspectAnonPath(request.url);
  if (inspection.kind === "invalid_traversal") {
    return new Response(
      JSON.stringify({
        error: {
          code: "anon_invalid_path",
          type: "invalid_request_error",
          message: "Invalid /anon/v1 request path",
        },
      }),
      {
        status: 400,
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        },
      }
    );
  }

  return new Response(
    JSON.stringify({
      error: {
        code: "anon_route_not_allowed",
        type: "not_found_error",
        message: "Route is not allowed on /anon/v1/*",
      },
    }),
    {
      status: 404,
      headers: {
        ...CORS_HEADERS,
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      },
    }
  );
}

export async function GET(request: Request) {
  return buildAnonDenyResponse(request);
}

export async function POST(request: Request) {
  return buildAnonDenyResponse(request);
}

export async function PUT(request: Request) {
  return buildAnonDenyResponse(request);
}

export async function PATCH(request: Request) {
  return buildAnonDenyResponse(request);
}

export async function DELETE(request: Request) {
  return buildAnonDenyResponse(request);
}

export async function HEAD(request: Request) {
  const res = buildAnonDenyResponse(request);
  return new Response(null, { status: res.status, headers: res.headers });
}

export async function OPTIONS(request: Request) {
  return buildAnonDenyResponse(request);
}
