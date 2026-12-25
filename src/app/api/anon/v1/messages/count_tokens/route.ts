import { OPTIONS, handleCountTokensPost } from "@/app/api/v1/messages/count_tokens/route";
import { ANON_ENFORCED_GUARDRAIL_POLICY } from "@/lib/guardrails/anonPolicy";

export { OPTIONS };

export async function POST(request: Request) {
  return handleCountTokensPost(request, { guardrailPolicy: ANON_ENFORCED_GUARDRAIL_POLICY });
}
