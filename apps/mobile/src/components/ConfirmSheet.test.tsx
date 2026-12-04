import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  StyleSheet: { create: (s: unknown) => s },
  View: 'View',
  Text: 'Text',
}));
vi.mock('@/theme/tokens', () => ({
  space: new Proxy({}, { get: () => 0 }),
  type: new Proxy({}, { get: () => ({ fontSize: 0 }) }),
  usePalette: () => ({ textSecondary: 'secondary' }),
}));
vi.mock('./Sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('./PrimaryButton', () => ({ PrimaryButton: 'PrimaryButton' }));
vi.mock('./GhostButton', () => ({ GhostButton: 'GhostButton' }));
vi.mock('./TextButton', () => ({ TextButton: 'TextButton' }));
vi.mock('./ErrorNotice', () => ({ ErrorNotice: 'ErrorNotice' }));

import { ConfirmSheet } from './ConfirmSheet';

type El = ReactElement<Record<string, unknown> & { children?: ReactNode }>;

function all(node: ReactNode): El[] {
  return Children.toArray(node).flatMap((child) =>
    isValidElement(child) ? [child as El, ...all((child as El).props.children)] : [],
  );
}

const base = {
  visible: true,
  title: 'Delete Hermes?',
  message: 'Its chats and recents go too. This cannot be undone.',
  confirmLabel: 'Delete',
  onConfirm: vi.fn(),
  onCancel: vi.fn(),
};

it('uses a danger button for destructive actions and Cancel closes', () => {
  const sheet = ConfirmSheet({ ...base, tone: 'danger' }) as El;
  expect(sheet.type).toBe('Sheet');
  expect(sheet.props.onClose).toBe(base.onCancel);
  const nodes = all(sheet.props.children);
  const confirm = nodes.find((n) => n.type === 'GhostButton')!;
  expect(confirm.props).toMatchObject({ label: 'Delete', tone: 'danger', onPress: base.onConfirm });
  expect(nodes.find((n) => n.type === 'TextButton')!.props).toMatchObject({
    label: 'Cancel',
    onPress: base.onCancel,
  });
  expect(nodes.some((n) => n.type === 'PrimaryButton')).toBe(false);
});

it('uses the one cyan button for a non-destructive confirm', () => {
  const nodes = all(
    (ConfirmSheet({ ...base, confirmLabel: 'Send', tone: 'accent' }) as El).props.children,
  );
  expect(nodes.find((n) => n.type === 'PrimaryButton')!.props).toMatchObject({ label: 'Send' });
});

it('ignores a dismissal (backdrop, hardware Back) while busy', () => {
  const sheet = ConfirmSheet({ ...base, busy: true }) as El;
  const onClose = sheet.props.onClose as () => void;
  onClose();
  expect(base.onCancel).not.toHaveBeenCalled();
});

it('disables both buttons while busy', () => {
  const nodes = all((ConfirmSheet({ ...base, busy: true }) as El).props.children);
  expect(nodes.filter((n) => n.props.disabled === true)).toHaveLength(2);
});

it('stacks its buttons so 200% text never clips them', () => {
  const nodes = all((ConfirmSheet(base) as El).props.children);
  const actions = nodes.find((n) => n.props.testID === 'confirm-actions')!;
  expect(actions.props.style).toMatchObject({ flexDirection: 'column' });
});

it('shows an error above the buttons and keeps both buttons usable', () => {
  const error = { message: 'Could not reach the server. Try again.', retryable: true };
  const sheet = ConfirmSheet({ ...base, error }) as El;
  expect(sheet.props.visible).toBe(true);
  const nodes = all(sheet.props.children);
  const notice = nodes.find((n) => n.type === 'ErrorNotice')!;
  expect(notice.props.error).toBe(error);
  const order = Children.toArray(sheet.props.children).map(
    (c) => (c as El).props.testID ?? (c as El).type,
  );
  expect(order.indexOf('ErrorNotice')).toBeLessThan(order.indexOf('confirm-actions'));
  expect(nodes.filter((n) => n.props.disabled === true)).toHaveLength(0);
});

it('shows no error notice by default', () => {
  expect(all((ConfirmSheet(base) as El).props.children).some((n) => n.type === 'ErrorNotice')).toBe(
    false,
  );
});
