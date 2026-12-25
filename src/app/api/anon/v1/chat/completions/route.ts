import { OPTIONS, handleChatCompletionsPost } from "@/app/api/v1/chat/completions/route";
import { ANON_ENFORCED_GUARDRAIL_POLICY } from "@/lib/guardrails/anonPolicy";

export { OPTIONS };

export async function POST(request: Request) {
  return handleChatCompletionsPost(request, { guardrailPolicy: ANON_ENFORCED_GUARDRAIL_POLICY });
}
