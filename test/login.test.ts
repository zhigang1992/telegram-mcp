import { describe, expect, test } from 'bun:test';
import {
  describeSentCode,
  isResendInput,
  maskPhone,
  resendWaitSeconds,
} from '../src/login.js';

describe('maskPhone', () => {
  test('keeps country code and last 4 digits of an 11-digit number', () => {
    expect(maskPhone('79210994875')).toBe('+7921***4875');
  });
  test('masks the middle of longer numbers', () => {
    expect(maskPhone('4479210994875')).toBe('+4479*****4875');
  });
  test('short numbers keep only first and last digit', () => {
    expect(maskPhone('1234567')).toBe('1*****7');
    expect(maskPhone('12345678')).toBe('1******8');
  });
  test('never leaks the masked middle', () => {
    const masked = maskPhone('79210994875');
    expect(masked).not.toContain('099');
    expect(masked.includes('*')).toBe(true);
  });
});

describe('describeSentCode', () => {
  test('app delivery points at the Telegram service chat and mentions resend', () => {
    const lines = describeSentCode({ type: 'app', nextType: 'none', timeout: 0, length: 5 });
    const joined = lines.join('\n');
    expect(joined).toContain('sent via app');
    expect(joined).toContain('service chat');
    expect(joined).toContain('Code length: 5 digits.');
    expect(joined).toContain('No other delivery method is available for a resend.');
    expect(joined).toContain('Type "resend"');
    // No wait line when timeout is 0.
    expect(joined).not.toContain('Wait 0s');
  });

  test('surfaces nextType and the resend wait when present', () => {
    const lines = describeSentCode({ type: 'app', nextType: 'call', timeout: 60, length: 5 });
    const joined = lines.join('\n');
    expect(joined).toContain('it will be sent via call');
    expect(joined).toContain('Wait 60s before requesting a new code');
  });

  test('non-app delivery describes the phone channel and includes SMS beginning', () => {
    const lines = describeSentCode({ type: 'sms', nextType: 'none', timeout: 30, length: 5, beginning: '12345' });
    const joined = lines.join('\n');
    expect(joined).toContain('your phone via sms');
    expect(joined).toContain('Message begins with: "12345"');
  });
});

describe('isResendInput', () => {
  test('accepts resend/r in any case, trimmed', () => {
    expect(isResendInput('resend')).toBe(true);
    expect(isResendInput('RESEND')).toBe(true);
    expect(isResendInput('  r  ')).toBe(true);
  });
  test('rejects codes and other words', () => {
    expect(isResendInput('12345')).toBe(false);
    expect(isResendInput('r2')).toBe(false);
    expect(isResendInput('')).toBe(false);
  });
});

describe('resendWaitSeconds', () => {
  test('returns 0 when no wait was requested', () => {
    expect(resendWaitSeconds(1000, 0, 1000)).toBe(0);
  });
  test('counts down the remaining seconds', () => {
    // Sent at t=0 with a 60s wait; at t=25s there are 35s left.
    expect(resendWaitSeconds(0, 60, 25_000)).toBe(35);
  });
  test('clamps to 0 once the wait has elapsed', () => {
    expect(resendWaitSeconds(0, 60, 90_000)).toBe(0);
  });
});
