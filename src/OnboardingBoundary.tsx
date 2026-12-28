import { Component, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { OPERATOR_MAX, setOperator } from './operator';
import { markIntroSeen } from './prefs';

/** Plain, animation-free onboarding: used if the cinematic sequence throws, so the person can always identify and enter. */
export function PlainOnboarding() {
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const c = setOperator(draft);
    if (!c.ok) { setError(c.error); input.current?.focus(); return; }
    markIntroSeen();
  };
  return (
    <div className="intro plain-onboarding" role="dialog" aria-modal="true" aria-label="Operator identification">
      <form className="intro-body identify" onSubmit={submit} noValidate>
        <h2 className="id-title">Identify yourself, operator.</h2>
        <label htmlFor="op-name" className="id-label">Operator name</label>
        <input id="op-name" ref={input} className="id-input" value={draft} maxLength={OPERATOR_MAX} autoFocus autoComplete="nickname" spellCheck={false}
          aria-invalid={!!error} aria-describedby="op-help op-err" onChange={(e) => { setDraft(e.target.value); if (error) setError(''); }} />
        <p id="op-help" className="id-help">Letters, spaces, hyphens and apostrophes. This is a display name, not a login.</p>
        <p id="op-err" className="id-err" role="alert">{error}</p>
        <button type="submit" className="btn v-primary intro-go id-go">Enter command centre</button>
      </form>
    </div>
  );
}

/** Catches a failure inside the cinematic opening and falls back to PlainOnboarding. */
export class OnboardingBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(err: unknown) { console.error('[onboarding] cinematic opening failed; using the plain form', err); }
  render() { return this.state.failed ? <PlainOnboarding /> : this.props.children; }
}
