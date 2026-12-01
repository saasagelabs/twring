import { describe, expect, it, vi } from 'vitest';

import {
  createFeedbackSender,
  EMPTY_DRAFT,
  feedbackBody,
  showsIssues,
  withRating,
} from './feedback-draft';

describe('feedback on leave', () => {
  it('issues show only after 1 to 3 stars', () => {
    expect(showsIssues(EMPTY_DRAFT)).toBe(false);
    expect(showsIssues(withRating(EMPTY_DRAFT, 3))).toBe(true);
    expect(showsIssues(withRating(EMPTY_DRAFT, 4))).toBe(false);
  });

  it('four or five stars drop picked issues and the note', () => {
    const low = { rating: 2, issues: ['slow'] as const, note: 'laggy' };
    expect(withRating(low, 5)).toEqual({ rating: 5, issues: [], note: '' });
  });

  it('no star sends nothing', () => {
    expect(feedbackBody(EMPTY_DRAFT)).toBeUndefined();
  });

  it('a draft with a star becomes the request, note trimmed', () => {
    expect(feedbackBody({ rating: 2, issues: ['slow'], note: '  laggy ' })).toEqual({
      rating: 2,
      issues: ['slow'],
      note: 'laggy',
    });
    expect(feedbackBody({ rating: 4, issues: [], note: ' ' })).toEqual({ rating: 4, issues: [] });
  });

  it('leaving sends the latest draft once', () => {
    const send = vi.fn(() => Promise.resolve());
    const sender = createFeedbackSender(send);
    sender.update(withRating(EMPTY_DRAFT, 2));
    sender.update({ rating: 2, issues: ['cut_off'], note: '' });
    sender.leave();
    sender.leave();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({ rating: 2, issues: ['cut_off'] });
  });

  it('leaving with no star sends nothing', () => {
    const send = vi.fn(() => Promise.resolve());
    const sender = createFeedbackSender(send);
    sender.leave();
    expect(send).not.toHaveBeenCalled();
  });

  it('a failed send is swallowed: leaving never blocks', async () => {
    const send = vi.fn(() => Promise.reject(new Error('offline')));
    const sender = createFeedbackSender(send);
    sender.update(withRating(EMPTY_DRAFT, 1));
    expect(() => sender.leave()).not.toThrow();
    await Promise.resolve();
  });
  it('Send sends now, and leaving afterwards sends nothing more', async () => {
    const send = vi.fn(() => Promise.resolve());
    const sender = createFeedbackSender(send);
    sender.update(withRating(EMPTY_DRAFT, 5));
    await expect(sender.send()).resolves.toBe(true);
    sender.update(withRating(EMPTY_DRAFT, 1));
    sender.leave();
    await expect(sender.send()).resolves.toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({ rating: 5, issues: [] });
  });

  it('Send with no star sends nothing', async () => {
    const send = vi.fn(() => Promise.resolve());
    await expect(createFeedbackSender(send).send()).resolves.toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('a failed Send can be tried again, and leaving tries once more', async () => {
    const send = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(undefined);
    const sender = createFeedbackSender(send);
    sender.update(withRating(EMPTY_DRAFT, 2));
    await expect(sender.send()).resolves.toBe(false);
    sender.leave();
    await Promise.resolve();
    expect(send).toHaveBeenCalledTimes(2);
    await expect(sender.send()).resolves.toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
  });
});
