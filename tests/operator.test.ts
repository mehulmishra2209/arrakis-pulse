// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _reloadOperatorForTests, _resetOperatorForTests, clearOperator, getOperator, OPERATOR_KEY, OPERATOR_MAX, peekRecoveryNotice, setOperator, takeRecoveryNotice, validateOperatorName } from '../src/operator';

beforeEach(() => { localStorage.clear(); _resetOperatorForTests(); });
afterEach(() => { vi.restoreAllMocks(); });

describe('operator name validation (letters, spaces, hyphens, apostrophes)', () => {
  it('rejects empty, whitespace-only and non-string input', () => {
    for (const v of ['', '   ', '\n\t ', null, undefined, 42, {}]) expect(validateOperatorName(v).ok, String(v)).toBe(false);
  });
  it('rejects digits anywhere, with a specific message', () => {
    for (const v of ['Agent7', '7', '123', 'Mehul 2', 'Op7x']) { const c = validateOperatorName(v); expect(c.ok, v).toBe(false); if (!c.ok && v.length >= 2) expect(c.error).toMatch(/digits/i); }
  });
  it('rejects unsupported special characters, markup, control characters and emoji', () => {
    for (const v of ['<script>alert(1)</script>', 'a<b>', 'name;drop', 'a\u0000b', '😀😀', '"quoted"', 'Op_7', 'J. Atreides', 'a@b', 'a/b', 'a\\b', 'a+b', 'a=b', 'a&b', 'a%b', 'a#b']) expect(validateOperatorName(v).ok, v).toBe(false);
  });
  it('must start with a letter', () => {
    for (const v of ['-Anne', "'Neil", ' -x', '-']) expect(validateOperatorName(v).ok, v).toBe(false);
  });
  it('enforces length limits', () => {
    expect(validateOperatorName('A').ok).toBe(false);
    expect(validateOperatorName('x'.repeat(OPERATOR_MAX + 1)).ok).toBe(false);
    expect(validateOperatorName('x'.repeat(OPERATOR_MAX)).ok).toBe(true);
  });
  it('accepts Unicode letters, spaces, hyphens and apostrophes and normalises whitespace', () => {
    expect(validateOperatorName('  Mehul   Mishra ')).toEqual({ ok: true, name: 'Mehul Mishra' });
    for (const v of ["O'Brien", 'O\u2019Brien', 'Anne-Marie', 'Zoë', 'मेहुल', 'José María', '李雷', 'Ольга', 'Ælfric', 'Jean-Luc Picard']) expect(validateOperatorName(v).ok, v).toBe(true);
  });
});

describe('operator persistence and recovery', () => {
  it('stores a valid name and a reload re-reads it', () => {
    expect(getOperator()).toBeNull();
    expect(setOperator('  Stilgar  ')).toEqual({ ok: true, name: 'Stilgar' });
    expect(localStorage.getItem(OPERATOR_KEY)).toBe('Stilgar');
    _reloadOperatorForTests();
    expect(getOperator()).toBe('Stilgar');
  });
  it('does not store an invalid name', () => {
    expect(setOperator('<b>').ok).toBe(false);
    expect(setOperator('Agent7').ok).toBe(false);
    expect(getOperator()).toBeNull();
    expect(localStorage.getItem(OPERATOR_KEY)).toBeNull();
  });
  it('a corrupt or hand-edited stored value is discarded, removed, never displayed, and flagged once for the name screen', () => {
    for (const bad of ['<img src=x onerror=alert(1)>', '1234', '', 'x', 'a'.repeat(500), '\u0000\u0001']) {
      localStorage.setItem(OPERATOR_KEY, bad);
      _reloadOperatorForTests();
      expect(getOperator(), JSON.stringify(bad).slice(0, 30)).toBeNull();
      expect(localStorage.getItem(OPERATOR_KEY)).toBeNull();
      expect(peekRecoveryNotice()).toBe(true);
      expect(takeRecoveryNotice()).toBe(true);
      expect(takeRecoveryNotice()).toBe(false);
    }
  });
  it('missing storage is not an error', () => {
    expect(getOperator()).toBeNull();
    expect(peekRecoveryNotice()).toBe(false);
  });
  it('blocked or throwing storage never crashes: reading gives no identity, writing keeps the name for this page', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    _reloadOperatorForTests();
    expect(getOperator()).toBeNull();
    expect(setOperator('Chani')).toEqual({ ok: true, name: 'Chani' });
    expect(getOperator()).toBe('Chani'); // works in memory even though it cannot be saved
  });
  it('can be cleared, and follows another tab that clears or changes it', () => {
    setOperator('Chani');
    clearOperator();
    expect(getOperator()).toBeNull();
    setOperator('Chani');
    localStorage.removeItem(OPERATOR_KEY);
    window.dispatchEvent(new StorageEvent('storage', { key: OPERATOR_KEY }));
    expect(getOperator()).toBeNull();
    localStorage.setItem(OPERATOR_KEY, 'Jessica');
    window.dispatchEvent(new StorageEvent('storage', { key: OPERATOR_KEY, newValue: 'Jessica' }));
    expect(getOperator()).toBe('Jessica');
  });
});
