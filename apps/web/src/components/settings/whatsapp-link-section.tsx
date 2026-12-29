import { useNumbers } from '../../lib/numbers';
import {
  linkableNumbers,
  WHATSAPP_LINK_COPY,
  WhatsAppNumberLinkCard,
} from '../numbers/whatsapp-link-card';
import { SettingsSection } from './section';

export const WHATSAPP_LINK_SECTION = { id: 'whatsapp-link', ...WHATSAPP_LINK_COPY };

/**
 * The WhatsApp link, QR code and website button in Settings, one card per WhatsApp number, the same
 * cards the Numbers page shows. Nothing until the workspace has a number that can take WhatsApp.
 */
export function WhatsAppLinkSection() {
  const numbers = useNumbers();
  const list = numbers.data ? linkableNumbers(numbers.data) : [];
  if (list.length === 0) return null;
  return (
    <SettingsSection {...WHATSAPP_LINK_SECTION}>
      {list.map((number) => (
        <WhatsAppNumberLinkCard key={number.id} number={number} />
      ))}
    </SettingsSection>
  );
}
