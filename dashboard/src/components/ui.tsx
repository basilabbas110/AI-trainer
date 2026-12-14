import type { ReactNode } from 'react';
import { label } from '../lib/format';

export function Card({ title, actions, children, className = '' }: { title?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`card ${className}`}>
      {(title || actions) && (
        <div className="row between" style={{ marginBottom: 12 }}>
          {title ? <h2 style={{ margin: 0 }}>{title}</h2> : <span />}
          {actions}
        </div>
      )}
      {children}
    </section>
  );
}

export function Stat({ k, v, d }: { k: string; v: ReactNode; d?: ReactNode }) {
  return (
    <div className="card stat">
      <div className="k">{k}</div>
      <div className="v">{v}</div>
      {d && <div className="d">{d}</div>}
    </div>
  );
}

const TONE: Record<string, string> = {
  paid: 'good', completed: 'good', analysed: 'good', active: 'good', sent: 'good', approved: 'good', achieved: 'good',
  pending: 'warn', needs_review: 'warn', processing: 'warn', uploaded: 'warn', draft: 'warn', scheduled: 'brand', confirmed: 'brand',
  failed: 'bad', no_show: 'bad', cancelled: 'bad', refunded: 'bad', exhausted: 'bad', expired: 'bad',
};
export function Badge({ value }: { value: string | null | undefined }) {
  if (!value) return null;
  return <span className={`badge ${TONE[value] ?? ''}`}>{label(value)}</span>;
}

export function Tabs<T extends string>({ tabs, value, onChange }: { tabs: [T, string][]; value: T; onChange: (t: T) => void }) {
  return (
    <div className="tabs">
      {tabs.map(([k, l]) => (
        <button key={k} className={k === value ? 'on' : ''} onClick={() => onChange(k)}>
          {l}
        </button>
      ))}
    </div>
  );
}

export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal">
        <div className="row between" style={{ marginBottom: 14 }}>
          <h2 style={{ margin: 0 }}>{title}</h2>
          <button className="link" onClick={onClose} aria-label="Close">✕</button>
        </div>
        {children}
      </div>
    </div>
  );
}

export const Empty = ({ children }: { children: ReactNode }) => <div className="empty">{children}</div>;
export const ErrorBox = ({ error }: { error: string | null }) => (error ? <div className="error">{error}</div> : null);
export const Loading = () => <div className="empty">Loading…</div>;

export function ScoreBar({ name, value }: { name: string; value: number }) {
  return (
    <div>
      <div className="row between small"><span>{label(name)}</span><strong>{Math.round(value)}%</strong></div>
      <div className="bar"><div style={{ width: `${Math.max(0, Math.min(100, value))}%` }} /></div>
    </div>
  );
}
