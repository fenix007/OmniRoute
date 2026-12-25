import { OPTIONS, handleMessagesPost } from "@/app/api/v1/messages/route";
import { ANON_ENFORCED_GUARDRAIL_POLICY } from "@/lib/guardrails/anonPolicy";

export { OPTIONS };

export async function POST(request: Request, context?: unknown) {
  return handleMessagesPost(request, context, { guardrailPolicy: ANON_ENFORCED_GUARDRAIL_POLICY });
}
