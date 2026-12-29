import { STARTERS, type StarterTemplate } from '@knoqra/core';
import type { MessageTemplate } from './inbox';

/** The starter templates the workspace doesn't have yet, by their WhatsApp name. */
export function missingStarters(templates: readonly MessageTemplate[]): StarterTemplate[] {
  const names = new Set(templates.map((t) => t.whatsappTemplateName).filter(Boolean));
  return STARTERS.filter((starter) => !names.has(starter.key));
}

const key = (orgId: string) => `knoqra:whatsapp-starters-hidden:${orgId}`;

/** Whether an owner or admin said "Not now" to the starters in this browser. */
export function startersHidden(orgId: string): boolean {
  try {
    return localStorage.getItem(key(orgId)) === '1';
  } catch {
    return false;
  }
}

export function hideStarters(orgId: string): void {
  try {
    localStorage.setItem(key(orgId), '1');
  } catch {
    // Private mode: the offer just shows again next time.
  }
}
