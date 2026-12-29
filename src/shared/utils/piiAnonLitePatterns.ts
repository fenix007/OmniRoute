/**
 * VIBE-87 PII Lite opt-in rules for `/anon/v1/*` (`enforce_anon` mode).
 *
 * Shared by BOTH request masking (`src/shared/utils/inputSanitizer.ts`) and
 * response/SSE/log sanitization (`src/lib/piiSanitizer.ts`). Every rule is
 * strictly `optIn: true`, bounded (ReDoS-safe), and paired with a checksum or
 * context validator where bare digits/words would risk false positives.
 *
 * Standard `/v1/*` traffic with default flags is unaffected.
 *
 * @module shared/utils/piiAnonLitePatterns
 */

import {
  digitsOnly,
  isRepeatedDigit,
  isValidIBAN,
  isValidRU_SNILS,
  type CompiledGdprPopiaRule,
} from "./piiPatterns";

const RU_PASSPORT_CUE =
  /(?<![\p{L}\p{N}_])(?:паспорт\p{L}*|загран\p{L}*|passport|серия|seria|удостоверен\p{L}*)(?![\p{L}\p{N}_])/iu;

const RU_FOREIGN_PASSPORT_CUE =
  /(?<![\p{L}\p{N}_])(?:загран(?:паспорт\p{L}*)?|foreign\s+passport|паспорт\p{L}*|passport)(?![\p{L}\p{N}_])/iu;

const RU_PASSPORT_DEPT_CUE =
  /(?<![\p{L}\p{N}_])(?:код\s+подразделен\p{L}*|подразделен\p{L}*|к\/п)(?![\p{L}\p{N}_])/iu;

const RU_KPP_CUE = /(?<![\p{L}\p{N}_])(?:кпп|kpp)(?![\p{L}\p{N}_])/iu;

const CARD_CODE_CUE =
  /(?<![\p{L}\p{N}_])(?:cvv2?|cvc2?|cid|pin|пин(?:-?код)?)(?![\p{L}\p{N}_])[\s"'`]*[:=#-][\s"'`]*$/iu;

const CARD_EXPIRY_CUE =
  /(?<![\p{L}\p{N}_])(?:срок(?:\s+(?:карты|действия))?|exp(?:iry|iration|ires)?|valid\s+thru|годен\s+до)(?![\p{L}\p{N}_])[\s"'`]*[:=#-]?[\s"'`]*$/iu;

const OTP_CODE_CUE =
  /(?<![\p{L}\p{N}_])(?:otp|код\s+из\s+(?:sms|смс)|(?:sms|смс)-?код|одноразов\p{L}*\s+код|verification\s+code|2fa\s+code|totp)(?![\p{L}\p{N}_])[\s"'`]*[:=#-][\s"'`]*$/iu;

const SWIFT_CUE =
  /(?<![\p{L}\p{N}_])(?:swift|bic|свифт)(?:[\s/-]+(?:bic|код|code))?(?![\p{L}\p{N}_])[\s"'`]*[:=#-][\s"'`]*$/iu;

const SENSITIVE_DATE_CUE =
  /(?<![\p{L}\p{N}_])(?:дата\s+(?:рождения|выдачи)|born|dob|birth\s*date|issue\s*date)(?![\p{L}\p{N}_])[\s"'`]*[:=#-][\s"'`]*$/iu;

const ANON_SECRET_LABEL_CUE =
  /(?<![\p{L}\p{N}_-])(?:[\p{L}\p{N}_-]{0,32}(?:password|passwd|passphrase|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|secret[_-]?key|private[_-]?key|парол[ьяеию]|секрет\p{L}*|токен\p{L}*|session[_-]?id|ключ\s+доступа|код\s+доступа))["']?\s*[:=]\s*["']?$/iu;

const BENIGN_SECRET_PROSE = new Set([
  "required",
  "none",
  "null",
  "true",
  "false",
  "empty",
  "missing",
  "invalid",
  "expired",
  "changed",
  "updated",
  "reset",
  "optional",
  "placeholder",
  "example",
  "string",
  "secret",
  "password",
  "token",
  "обязателен",
  "обязательно",
  "нет",
  "пусто",
  "пример",
]);

const PLACEHOLDER_URL_PASSWORD_RE =
  /^(?:\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*|%[A-Za-z_][A-Za-z0-9_]*%|<[A-Za-z0-9_.-]{1,64}>)$/;

const SAFE_CODE_ENV_EXPR_RE =
  /^(?:process\.env\.|import\.meta\.env\.|Deno\.env\.|Bun\.env\.|os\.(?:getenv|environ)\b|System\.getenv\b|Environment\.GetEnvironmentVariable\b|std::env::var\b|ENV\.(?:fetch|key)\b|config\.get\b|getenv\b|env\s*\()/i;

const IGNORED_ZERO_WIDTH_CHARS = new Set([
  "\u200B", // Zero Width Space
  "\u200C", // Zero Width Non-Joiner
  "\u200D", // Zero Width Joiner
  "\u200E", // Left-to-Right Mark
  "\u200F", // Right-to-Left Mark
  "\uFEFF", // Byte Order Mark
  "\u2060", // Word Joiner
  "\u00AD", // Soft Hyphen
  "\u202A",
  "\u202B",
  "\u202C",
  "\u202D",
  "\u202E",
  "\u2066",
  "\u2067",
  "\u2068",
  "\u2069",
]);

const IGNORED_ZERO_WIDTH_RE = /[\u200B-\u200F\uFEFF\u2060\u00AD\u202A-\u202E\u2066-\u2069]/g;

/** Check whether text contains any invisible zero-width, word-joiner, soft-hyphen, or bidi char. */
export function hasAnonIgnoredChars(text: string): boolean {
  IGNORED_ZERO_WIDTH_RE.lastIndex = 0;
  return IGNORED_ZERO_WIDTH_RE.test(text);
}

/**
 * Build an index-preserving map of `text` with zero-width/word-joiner/bidi chars removed.
 * Returns `null` when `text` contains no ignored chars (zero allocation on normal text).
 * Consumers scan `cleanText` and map matched `[cleanStart, cleanEnd)` spans back to the
 * original string via `cleanToOrig`, preserving non-PII ZWJ emojis and ligatures intact.
 */
export function buildAnonCleanTextMap(
  text: string
): { cleanText: string; cleanToOrig: number[] } | null {
  if (!hasAnonIgnoredChars(text)) return null;
  const cleanToOrig: number[] = [];
  let cleanText = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (!IGNORED_ZERO_WIDTH_CHARS.has(ch)) {
      cleanToOrig.push(i);
      cleanText += ch;
    }
  }
  cleanToOrig.push(text.length);
  return { cleanText, cleanToOrig };
}

/** Strip zero-width and bidi obfuscation characters before scanning under `enforce_anon`. */
export function stripAnonIgnoredChars(text: string): string {
  IGNORED_ZERO_WIDTH_RE.lastIndex = 0;
  return IGNORED_ZERO_WIDTH_RE.test(text) ? text.replace(IGNORED_ZERO_WIDTH_RE, "") : text;
}

function isValidHttpBasicAuthUrl(match: string): boolean {
  const schemeEnd = match.indexOf("://");
  if (schemeEnd < 0) return false;
  const rest = match.slice(schemeEnd + 3);
  const colonIdx = rest.indexOf(":");
  if (colonIdx <= 0) return false;
  const password = rest.slice(colonIdx + 1, -1); // strip trailing '@'
  return password.length > 0 && !PLACEHOLDER_URL_PASSWORD_RE.test(password);
}

function isValidObfuscatedRuPassport(value: string): boolean {
  const digits = digitsOnly(value);
  if (digits.length !== 10 || isRepeatedDigit(digits)) return false;
  const series = digits.slice(0, 4);
  const num = digits.slice(4);
  return !series.startsWith("00") && num !== "000000";
}

function hasSeparatorCue(context: string): boolean {
  return (
    context.includes(":") || context.includes("=") || context.includes("-") || context.includes("#")
  );
}

function isValidIdnEmail(value: string): boolean {
  const atIndex = value.lastIndexOf("@");
  if (atIndex <= 0 || atIndex >= value.length - 3) return false;
  const domain = value.slice(atIndex + 1);
  const dotIndex = domain.lastIndexOf(".");
  if (dotIndex <= 0 || dotIndex >= domain.length - 2) return false;
  const tld = domain.slice(dotIndex + 1);
  if (/^xn--[A-Za-z0-9]{1,59}(?:-[A-Za-z0-9]{1,59}){0,3}$/i.test(tld)) return true;
  return /^\p{L}{2,24}$/u.test(tld);
}

function isValidExtendedRuPassport(value: string, context: string): boolean {
  const trimmed = value.trim();
  const hyphenated = /^(\d{2})-(\d{2})-(\d{6})$/.exec(trimmed);
  if (hyphenated) {
    const series = hyphenated[1] + hyphenated[2];
    const num = hyphenated[3];
    return !series.startsWith("00") && num !== "000000" && !isRepeatedDigit(series + num);
  }
  const fourDashSix = /^(\d{4})-(\d{6})$/.exec(trimmed);
  if (fourDashSix) {
    const series = fourDashSix[1];
    const num = fourDashSix[2];
    if (series.startsWith("00") || num === "000000" || isRepeatedDigit(series + num)) return false;
    return RU_PASSPORT_CUE.test(context);
  }
  if (/^\d{10}$/.test(trimmed)) {
    const series = trimmed.slice(0, 4);
    const num = trimmed.slice(4);
    if (series.startsWith("00") || num === "000000" || isRepeatedDigit(trimmed)) return false;
    return RU_PASSPORT_CUE.test(context);
  }
  const foreign = /^(\d{2})[-\s]?(\d{7})$/.exec(trimmed);
  if (foreign) {
    const series = foreign[1];
    const num = foreign[2];
    if (series === "00" || num === "0000000" || isRepeatedDigit(series + num)) return false;
    return RU_FOREIGN_PASSPORT_CUE.test(context);
  }
  return false;
}

function isValidIntlPhoneE164(value: string, context: string): boolean {
  if (/(?:https?:\/\/|\/)\S*$/i.test(context)) return false;
  const digits = digitsOnly(value);
  if (digits.length < 9 || digits.length > 15 || isRepeatedDigit(digits)) return false;
  return true;
}

function isValidAnonLabelledSecret(value: string, context: string): boolean {
  if (!context.includes(":") && !context.includes("=")) return false;
  if (!ANON_SECRET_LABEL_CUE.test(context)) return false;
  if (SAFE_CODE_ENV_EXPR_RE.test(value)) return false;
  const lower = value.toLowerCase();
  if (BENIGN_SECRET_PROSE.has(lower)) return false;
  const hasNonAlphaComplexity = /\d/.test(value) || /[^A-Za-z\p{L}]/u.test(value);
  if (hasNonAlphaComplexity) return value.length >= 4;
  return value.length >= 6 && ((/[A-Z]/.test(value) && /[a-z]/.test(value)) || value.length >= 12);
}

/**
 * Rules that must run BEFORE the ASCII `email` rule under `enforce_anon` so
 * `https://user:pass@host` and Cyrillic/punycode emails are redacted whole
 * instead of being partially eaten by the ASCII email regex.
 */
export function buildAnonLitePreEmailRules(): CompiledGdprPopiaRule[] {
  return [
    {
      name: "http_basic_auth_url",
      regex: /https?:\/\/[^:/@\s"']{1,128}:[^:/@\s"']{1,128}@/gi,
      replacement: "[REDACTED:connection_string]",
      severity: "high",
      validate: isValidHttpBasicAuthUrl,
      optIn: true,
    },
    {
      name: "url_query_token",
      regex:
        /(?<=[?&](?:token|access_token|auth_token|id_token|refresh_token|reset_token|session_id|sid)=)[A-Za-z0-9._~%+-]{8,256}(?=$|[^A-Za-z0-9._~%+-])/gi,
      replacement: "[REDACTED:url_token]",
      severity: "high",
      validate: () => true,
      optIn: true,
    },
    {
      name: "email_idn",
      regex:
        /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]{1,64}@[\p{L}\p{N}-]{1,63}(?:\.[\p{L}\p{N}-]{1,63}){1,6}(?![\p{L}\p{N}-])/gu,
      replacement: "[EMAIL_REDACTED]",
      severity: "medium",
      validate: (match) => isValidIdnEmail(match),
      optIn: true,
    },
  ];
}

/**
 * Opt-in Lite PII & secret rules active under `enforce_anon` (both preCall and postCall/SSE/logs).
 */
export function buildAnonLiteRules(): CompiledGdprPopiaRule[] {
  return [
    {
      name: "telegram_bot_token",
      regex: /(?<![A-Za-z0-9_])\d{8,10}:[A-Za-z0-9_-]{30,50}(?![A-Za-z0-9_-])/g,
      replacement: "[REDACTED:telegram]",
      severity: "high",
      validate: () => true,
      optIn: true,
    },
    {
      name: "google_oauth_token",
      regex: /(?<![A-Za-z0-9_])ya29\.[A-Za-z0-9._-]{20,256}(?![A-Za-z0-9._-])/g,
      replacement: "[REDACTED:google_oauth]",
      severity: "high",
      validate: () => true,
      optIn: true,
    },
    {
      name: "snils_ru_compact",
      regex: /(?<![A-Za-z0-9_])\d{11}(?![A-Za-z0-9_])/g,
      replacement: "[RU_SNILS_REDACTED]",
      severity: "high",
      validate: (match) => isValidRU_SNILS(match),
      optIn: true,
    },
    {
      name: "passport_ru_extended",
      regex:
        /(?<![A-Za-z0-9_])(?:\d{2}-\d{2}-\d{6}|\d{4}-\d{6}|\d{10}|\d{2}[-\s]?\d{7})(?![A-Za-z0-9_])/g,
      replacement: "[RU_PASSPORT_REDACTED]",
      severity: "high",
      validate: isValidExtendedRuPassport,
      optIn: true,
    },
    {
      name: "passport_dept_code_ru",
      regex: /(?<![A-Za-z0-9_])\d{3}-\d{3}(?![A-Za-z0-9_])/g,
      replacement: "[RU_PASSPORT_DEPT_REDACTED]",
      severity: "medium",
      validate: (_match, context) => RU_PASSPORT_DEPT_CUE.test(context),
      optIn: true,
    },
    {
      name: "ru_kpp",
      regex: /(?<![A-Za-z0-9_])\d{9}(?![A-Za-z0-9_])/g,
      replacement: "[RU_KPP_REDACTED]",
      severity: "medium",
      validate: (match, context) =>
        !match.startsWith("00") && !isRepeatedDigit(match) && RU_KPP_CUE.test(context),
      optIn: true,
    },
    {
      name: "card_expiry",
      regex: /(?<![A-Za-z0-9_])(?:0[1-9]|1[0-2])\/(?:2\d|3\d|4\d|\d{4})(?![A-Za-z0-9_])/g,
      replacement: "[CARD_EXPIRY_REDACTED]",
      severity: "medium",
      validate: (_match, context) => CARD_EXPIRY_CUE.test(context),
      optIn: true,
    },
    {
      name: "card_cvv_pin",
      regex: /(?<![A-Za-z0-9_])\d{3,4}(?![A-Za-z0-9_])/g,
      replacement: "[CARD_CODE_REDACTED]",
      severity: "high",
      validate: (_match, context) => hasSeparatorCue(context) && CARD_CODE_CUE.test(context),
      optIn: true,
    },
    {
      name: "otp_code",
      regex: /(?<![A-Za-z0-9_])\d{4,8}(?![A-Za-z0-9_])/g,
      replacement: "[OTP_REDACTED]",
      severity: "high",
      validate: (_match, context) => hasSeparatorCue(context) && OTP_CODE_CUE.test(context),
      optIn: true,
    },
    {
      name: "phone_intl_e164",
      regex: /(?<![A-Za-z0-9_])\+[1-9]\d{0,2}(?:[\s.-]?\(?\d{1,5}\)?){1,5}(?![A-Za-z0-9_])/g,
      replacement: "[PHONE_REDACTED]",
      severity: "medium",
      validate: isValidIntlPhoneE164,
      optIn: true,
    },
    {
      name: "iban_spaced",
      regex:
        /(?<![A-Za-z0-9_])[A-Z]{2}\d{2}(?:[ \t](?:[A-Z]{4}(?=[ \t]\d)|(?=[A-Z0-9]*\d)[A-Z0-9]{2,16})){2,7}(?:[ \t](?=[A-Z0-9]*\d)[A-Z0-9]{1,4})?(?![A-Za-z0-9_])/g,
      replacement: "[IBAN_REDACTED]",
      severity: "high",
      validate: (match) => isValidIBAN(match),
      optIn: true,
    },
    {
      name: "swift_bic",
      regex: /(?<![A-Za-z0-9_])[A-Z]{6}[A-Z0-9]{2}(?:[A-Z0-9]{3})?(?![A-Za-z0-9_])/g,
      replacement: "[SWIFT_REDACTED]",
      severity: "medium",
      validate: (_match, context) => hasSeparatorCue(context) && SWIFT_CUE.test(context),
      optIn: true,
    },
    {
      name: "ru_sensitive_date",
      regex: /(?<![A-Za-z0-9_])(?:\d{2}\.\d{2}\.\d{4}|\d{4}-\d{2}-\d{2})(?![A-Za-z0-9_])/g,
      replacement: "[DATE_REDACTED]",
      severity: "medium",
      validate: (_match, context) => hasSeparatorCue(context) && SENSITIVE_DATE_CUE.test(context),
      optIn: true,
    },
    {
      name: "passport_ru_obfuscated",
      regex:
        /(?<![\dA-Za-z_])\d{2}[ \u200B-\u200F\uFEFF\u2060\u00AD\u202A-\u202E\u2066-\u2069]?\d{2}[\u200B-\u200F\uFEFF\u2060\u00AD\u202A-\u202E\u2066-\u2069]+\d{6}(?![\dA-Za-z_])/g,
      replacement: "[RU_PASSPORT_REDACTED]",
      severity: "high",
      validate: isValidObfuscatedRuPassport,
      optIn: true,
    },
    {
      name: "anon_labelled_secret",
      regex:
        /(?<=[:=\s"'])(?![$%\[<{])[^\s"'\\,;()\[\]{}<>:=]{3,128}={0,2}(?=$|[\s"'\\,;)\]}<>])/gu,
      replacement: "[REDACTED:secret]",
      severity: "high",
      validate: isValidAnonLabelledSecret,
      optIn: true,
    },
  ];
}
