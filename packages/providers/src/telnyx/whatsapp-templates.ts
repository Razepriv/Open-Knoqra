import { z } from 'zod';

/**
 * Telnyx's WhatsApp template list (`GET /v2/whatsapp/message_templates`). `filter[waba_id]` takes
 * Meta's WABA id (Telnyx's own account UUID matches nothing), and each template names its account
 * as `whatsapp_business_account.id`, Meta's id again. Checked live on 2026-11-30.
 */
export const whatsappTemplateItemSchema = z.object({
  id: z.string().min(1).max(128),
  template_id: z.string().nullish(),
  name: z.string().min(1).max(512),
  language: z.string().min(1).max(16),
  category: z.string().nullish(),
  status: z.string().nullish(),
  rejection_reason: z.string().nullish(),
  quality_rating: z.string().nullish(),
  parameter_format: z.string().nullish(),
  components: z.array(z.record(z.string(), z.unknown())).nullish(),
  whatsapp_business_account: z.object({ id: z.string().nullish() }).nullish(),
});

export const whatsappTemplatesPageSchema = z.object({
  data: z.array(z.unknown()),
  meta: z
    .object({ page_number: z.number().optional(), total_pages: z.number().optional() })
    .optional(),
});

/** One WhatsApp template, as KNOQRA keeps it. */
export interface WhatsAppTemplateRecord {
  /** Telnyx's template id (a UUID): the id templates are read, changed and sent by. */
  providerTemplateId: string;
  /** Meta's template id, when Telnyx gives it. */
  metaTemplateId: string | null;
  /** Meta's WABA id the template belongs to, or null when Telnyx did not say. */
  wabaId: string | null;
  name: string;
  language: string;
  /** `marketing`, `utility` or `authentication` (lowercased), or null when unknown. */
  category: string | null;
  /** Meta's status, upper case (APPROVED, PENDING, REJECTED, PAUSED, DISABLED, ...). */
  status: string;
  /** Meta's rejection reason, or null for none (Telnyx answers `NONE`). */
  rejectionReason: string | null;
  /** Meta's quality rating (GREEN, YELLOW, RED, UNKNOWN), or null. */
  quality: string | null;
  /** `POSITIONAL` or `NAMED`, or null. */
  parameterFormat: string | null;
  components: Record<string, unknown>[];
}

/** The listing of one account's templates. `complete` is false when a page could not be read whole. */
export interface WhatsAppTemplateListing {
  templates: WhatsAppTemplateRecord[];
  /** False when a row could not be read or the pages ran past the limit: nothing may be treated as gone. */
  complete: boolean;
}

const clean = (value: string | null | undefined): string | null => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
};

/** One listed row as a record, or null when it does not have the fields KNOQRA needs. */
export function whatsappTemplateRecordOf(row: unknown): WhatsAppTemplateRecord | null {
  const parsed = whatsappTemplateItemSchema.safeParse(row);
  if (!parsed.success) return null;
  const t = parsed.data;
  const reason = clean(t.rejection_reason);
  return {
    providerTemplateId: t.id,
    metaTemplateId: clean(t.template_id),
    wabaId: clean(t.whatsapp_business_account?.id),
    name: t.name,
    language: t.language,
    category: clean(t.category)?.toLowerCase() ?? null,
    status: clean(t.status)?.toUpperCase() ?? 'UNKNOWN',
    rejectionReason: reason && reason.toUpperCase() !== 'NONE' ? reason : null,
    quality: clean(t.quality_rating)?.toUpperCase() ?? null,
    parameterFormat: clean(t.parameter_format)?.toUpperCase() ?? null,
    components: t.components ?? [],
  };
}
