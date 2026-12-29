// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mutateAsync = vi.hoisted(() => vi.fn());
vi.mock('../../lib/contact360-queries', () => ({
  useSetPermission: () => ({ mutateAsync, isPending: false }),
}));

import { RecordConsentDialog } from './record-consent-dialog';

afterEach(() => {
  cleanup();
  mutateAsync.mockReset();
});

function open(props: Partial<Parameters<typeof RecordConsentDialog>[0]> = {}) {
  const onOpenChange = vi.fn();
  const onSaved = vi.fn();
  render(
    <RecordConsentDialog
      contactId="ct_1"
      contactName="Ada"
      open
      onOpenChange={onOpenChange}
      onSaved={onSaved}
      {...props}
    />,
  );
  return { onOpenChange, onSaved };
}

describe('Record consent in one step', () => {
  it('has a checkbox for each channel and one evidence field', () => {
    open();
    for (const label of ['Manual calls', 'SMS', 'WhatsApp', 'AI voice', 'Recording']) {
      expect(screen.getByRole('checkbox', { name: label })).toBeTruthy();
    }
    expect(screen.getAllByRole('textbox')).toHaveLength(1);
  });

  it('grants each ticked channel once, with the same evidence, and closes', async () => {
    mutateAsync.mockResolvedValue({});
    const { onOpenChange, onSaved } = open();
    fireEvent.click(screen.getByRole('checkbox', { name: 'SMS' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Recording' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Said yes on the phone' } });
    fireEvent.click(screen.getByRole('button', { name: 'Record consent' }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(mutateAsync).toHaveBeenCalledTimes(2);
    expect(mutateAsync).toHaveBeenCalledWith({
      channel: 'sms',
      status: 'granted',
      evidence: 'Said yes on the phone',
    });
    expect(mutateAsync).toHaveBeenCalledWith({
      channel: 'recording',
      status: 'granted',
      evidence: 'Said yes on the phone',
    });
    expect(onSaved).toHaveBeenCalledWith('Consent recorded for Ada: SMS, Recording.');
  });

  it('cannot save with nothing ticked', () => {
    open();
    expect(
      (screen.getByRole('button', { name: 'Record consent' }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it('starts with the channels it is given ticked (recording, from a live call)', () => {
    open({ initial: ['recording'] });
    expect((screen.getByRole('checkbox', { name: 'Recording' }) as HTMLInputElement).checked).toBe(
      true,
    );
    expect((screen.getByRole('checkbox', { name: 'SMS' }) as HTMLInputElement).checked).toBe(false);
  });

  it('keeps the dialog open and the failed channel ticked when one fails', async () => {
    mutateAsync.mockImplementation(async (input: { channel: string }) => {
      if (input.channel === 'sms') throw new Error('no');
      return {};
    });
    const { onOpenChange } = open();
    fireEvent.click(screen.getByRole('checkbox', { name: 'SMS' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'WhatsApp' }));
    fireEvent.click(screen.getByRole('button', { name: 'Record consent' }));
    await screen.findByRole('alert');
    expect(onOpenChange).not.toHaveBeenCalled();
    expect((screen.getByRole('checkbox', { name: 'SMS' }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole('checkbox', { name: 'WhatsApp' }) as HTMLInputElement).checked).toBe(
      false,
    );
  });
});
