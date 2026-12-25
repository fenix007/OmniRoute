import { OPTIONS, handleResponsesPost } from "@/app/api/v1/responses/route";
import { ANON_ENFORCED_GUARDRAIL_POLICY } from "@/lib/guardrails/anonPolicy";

export { OPTIONS };

export async function POST(request: Request) {
  return handleResponsesPost(request, { guardrailPolicy: ANON_ENFORCED_GUARDRAIL_POLICY });
}
