import { OPTIONS, handleEmbeddingsPost } from "@/app/api/v1/embeddings/route";
import { ANON_ENFORCED_GUARDRAIL_POLICY } from "@/lib/guardrails/anonPolicy";

export const dynamic = "force-dynamic";
export { OPTIONS };

export async function POST(request: Request, context?: unknown) {
  return handleEmbeddingsPost(request, context, {
    guardrailPolicy: ANON_ENFORCED_GUARDRAIL_POLICY,
  });
}
